import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'
import { compactBrokerPagingState, executeBrokerPaging, restoreBrokerPagingState, type BrokerPagingState } from '../../../toolbroker/ToolBrokerPaging'
import type { DevelopmentNews } from '../../../db/operations/developmentNews'
import { createCitationChoices } from '../session/knowledgeCitations'
import { directReadEvidence, withoutRefused, withoutRefusedEntries } from '../sdk/readEvidence'
import { changeOverviewMarkdown } from './changeOverviewMarkdown'
import { createChatKnowledgeReader } from './chatKnowledge'
import { knowledgeView } from './knowledgePresentation'

const mocks = vi.hoisted(() => ({ news: vi.fn(), evidence: vi.fn(), owner: vi.fn(() => true),
  hot: false, build: { build_commit: 'c9e91743d9c88f6916223fcded938ce8e0465287', build_time: '2026-12-25T02:30:00Z' as string | null } }))
vi.mock('../../../config/demoHot', async load => ({ ...await load<object>(), get isDemoHot() { return mocks.hot } }))
vi.mock('../../../services/RuntimeInstanceHeartbeatService', async load => ({ ...await load<object>(), getRuntimeBuildMetadata: () => mocks.build }))
vi.mock('../../../db/operations/developmentNews', async load => ({ ...await load<object>(), readDevelopmentNews: mocks.news }))
vi.mock('../../../db/operations/developmentEvidence', () => ({ readDevelopmentEvidence: mocks.evidence }))
// The stored chain of replacements, as one statement resolves it.
vi.mock('../../../db/repositories/atomicUnitCurrentResolution', async load => ({ ...await load<object>(), resolveCurrentUnits: async (_tx: unknown, { unitIds }: { unitIds: string[] }) =>
  new Map(unitIds.map(unit => { let at = entries.find(entry => id(entry.n) === unit); while (at?.successor) at = entries.find(entry => entry.n === at!.successor)
    return [unit, { current_unit_id: at ? id(at.n) : null }] })) }))
vi.mock('../../../db/repositories/knowledgeRead', async load => ({ ...await load<object>(), withPointVisibility: (_db: unknown, execute: () => unknown) => execute() }))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: mocks.owner }))

const tenantId = '00000000-0000-4000-8000-000000000001', userId = '10000000-0000-4000-8000-000000000001'
const id = (n: number) => '20000000-0000-4000-8000-' + String(n).padStart(12, '0')
const ref = (n: number) => 'atomic_unit:' + id(n)
type Entry = { n: number; at: string; text: string; state?: string; successor?: number; kind?: string; author?: string; label?: string }
let entries: Entry[]

function news(input: { size: number; workLog: boolean; after?: { id: string } }, extra: Partial<DevelopmentNews> = {}): DevelopmentNews {
  const valid = entries.filter(entry => entry.state !== 'superseded')
  const start = input.after ? valid.findIndex(entry => id(entry.n) === input.after!.id) + 1 : 0
  const days = [...new Set(valid.map(entry => entry.at.slice(0, 10)))]
  return { cut: '2026-12-28T00:00:00.000000Z', keys: valid.slice(start, start + input.size + 1).map(entry => ({ id: id(entry.n), at: entry.at, day: entry.at.slice(0, 10) })),
    counts: days.map(day => ({ day, kind: 'note', state: 'valid' as const, count: valid.filter(entry => entry.at.startsWith(day)).length })),
    replaced: entries.filter(entry => entry.state === 'superseded').map(entry => ({ id: id(entry.n), by: id(entry.successor!) })),
    earlier: null, release: null, ...extra }
}
// Like the stored read, it adds the direct successor of every entry that was asked for.
const evidence = (withheld: number[] = []) => async (_tx: unknown, _actor: unknown, ids: string[]) => new Map(entries
  .filter(entry => (ids.includes(id(entry.n)) || entries.some(old => old.successor === entry.n && ids.includes(id(old.n)))) && !withheld.includes(entry.n))
  .map(entry => [id(entry.n), { id: id(entry.n), original: entry.text, subject: 's', scope: 'p', label: entry.label ?? 'dev.finding', kind: entry.kind ?? 'note',
    authorKind: entry.author ?? 'agent', issue: null, event: 'e', targets: null, state: entry.state ?? 'active', current: true, valid: true, disputed: false,
    observed: entry.at, recorded: entry.at, successor: entry.successor ? id(entry.successor) : null, effective: entry.at, changed: entry.at, support: ['x'] }]))

const db = { isTransaction: true } as never
const read = (extra: object = {}) => createChatKnowledgeReader(db, { tenantId, actorId: userId, runId: 'run', userText: 'q' }, (() => { throw new Error('no search') }) as never)({
  domain: 'current_state', readMode: 'changes_digest', stores: ['development'], tenantId, userId, answerContract: 'list', count: 25,
  dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-25T03:00:00Z' }, ...extra } as never, async () => { throw new Error('the store reader is not needed') })
type Page = Awaited<ReturnType<typeof read>>
const envelope = (page: Page) => ({ status: 'success', records: page.records, provenance: { source_refs: page.meta.source_refs }, read_adapter_meta: page.meta })
function text(page: Page) {
  const sources = page.records.map(row => ({ tool: 'workspace_read', purpose: 'result', title: row.title, entity_type: 'atomic_unit', entity_id: row.ref, evidence_ids: [row.ref] }))
  return changeOverviewMarkdown(envelope(page), createCitationChoices().headings(sources as never))!
}
const filler = 'the reader of stored changes now answers with one page for the whole period of time'

describe('overview of what is new in development', () => {
  beforeEach(() => {
    entries = [
      { n: 1, at: '2026-12-25T02:11:00Z', text: 'Release-Stand of the chat.\nFirst line.\nLast line of the release.' },
      { n: 2, at: '2026-12-25T00:19:00Z', text: 'Rule about thinking: ' + filler + '. Second sentence.', kind: 'decision', author: 'owner', label: 'dev.decision' },
      { n: 3, at: '2026-12-22T10:17:00Z', text: 'Correction: ' + filler + '.' },
      { n: 4, at: '2026-12-22T09:19:00Z', text: 'Wrong statement: ' + filler + '.', state: 'superseded', successor: 3 },
      { n: 5, at: '2026-12-19T09:19:00Z', text: 'Old: ' + filler + '.' },
      { n: 6, at: '2026-12-19T08:19:00Z', text: 'Older: ' + filler + '.' },
    ]
    mocks.news.mockReset().mockImplementation(async (_tx, input) => news(input, { release: input.after ? null : id(1) }))
    mocks.evidence.mockReset().mockImplementation(evidence())
  })

  it.each([
    ['recorded request', '2026-12-27T15:51:00+01:00', '2026-12-27T23:45:00+01:00', '2026-12-27T22:42:53.924000Z', 126076],
    ['past', '2026-12-26T17:00:00Z', '2026-12-26T18:00:00Z', '2026-12-27T19:00:00Z', 0],
    ['exact end', '2026-12-26T17:00:00Z', '2026-12-26T18:00:00Z', '2026-12-26T18:00:00Z', 0],
    ['exact start', '2026-12-26T17:00:00Z', '2026-12-26T18:00:00Z', '2026-12-26T17:00:00Z', 3600000],
    ['future', '2026-12-27T22:44:00Z', '2026-12-27T22:45:00Z', '2026-12-27T22:42:53.924Z', 60000],
    ['fold', '2026-10-25T02:30:00+02:00', '2026-10-25T02:30:00+01:00', '2026-10-25T01:00:00Z', 1800000],
    ['spring', '2026-03-29T01:30:00+01:00', '2026-03-29T03:30:00+02:00', '2026-03-29T01:00:00Z', 1800000],
    ['missing', '2026-12-26T17:00:00Z', '2026-12-26T18:00:00Z', null, null],
    ['invalid', '2026-12-26T17:00:00Z', '2026-12-26T18:00:00Z', 'unverified', null],
  ] as const)('reports time separately from the end of an empty page, %s', async (_, from, to, cut, ms) => {
    entries = []
    mocks.news.mockImplementation(async (_tx, input) => news(input, { cut }))
    const page = await read({ dateRange: { from, to } })
    const sdk = knowledgeView(envelope(page))!, shown = text(page)
    const { timing, window } = page.meta.change_overview!
    expect(window).toEqual({ from, to })
    expect(timing.pending ? Date.parse(timing.pending.to) - Date.parse(timing.pending.from) : timing.observed ? 0 : null).toBe(ms)
    expect(sdk.coverage).toMatchObject({ requested: window, ...timing, has_more: false })
    expect(sdk.complete).toBe(ms === 0)
    expect(page.meta.coverage.predicate_exhausted).toBe(ms === 0)
    expect(shown).not.toContain('covers the whole period')
    expect(shown).toContain(sdk.source.limitations.find(note => note.startsWith('Requested [')))
    if (ms === null) expect(shown).toContain('boundary unknown')
    else if (ms) expect(shown).toContain('Pending [')
    expect(shown).not.toContain('withheld')
  })

  it('keeps the original cut and source exclusions even when the first page releases nothing', async () => {
    entries = [1, 2, 3].map(n => ({ n, at: '2026-12-19T0' + (9 - n) + ':00:00Z', text: 'Entry ' + n }))
    mocks.news.mockImplementation(async (_tx, input) => news(input, { cut: input.after ? '2026-12-28T00:00:00Z' : '2026-12-20T00:00:00Z' }))
    mocks.evidence.mockImplementation(evidence([1, 2]))
    const first = await read({ requestedCount: 2 })
    expect(first.records).toHaveLength(0)
    expect(text(first)).toContain('More lines of 2026-12-19 with page next.')
    expect(text(first)).not.toContain('undefined')
    const cursor = first.meta.continuation.token!
    const second = await read({ requestedCount: 2, cursor })
    expect(mocks.news.mock.calls.at(-1)![1].cut).toBe('2026-12-20T00:00:00Z')
    expect(second.meta.change_overview!.timing).toEqual(first.meta.change_overview!.timing)
    expect(second.records.map(row => row.ref)).toEqual([ref(3)])
    expect(second.meta.coverage).toMatchObject({ has_more: false, complete_for_request: false, status: 'partial' })
    expect(knowledgeView(envelope(second))!.complete).toBe(false)
    expect(text(second)).toContain('2 not released by the source check')
    await expect(read({ cursor, dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-26T00:00:00Z' } })).rejects.toThrow()
    await expect(read({ cursor: cursor + 'a' })).rejects.toThrow()
    await expect(read({ cursor, userId: id(1) })).rejects.toThrow()
    await expect(read({ cursor, tenantId: id(1) })).rejects.toThrow()
    mocks.owner.mockReturnValueOnce(false)
    await expect(read({ cursor })).rejects.toThrow('unavailable to this user')
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000)
      await expect(read({ cursor })).rejects.toMatchObject({ code: 'stale_cursor', reason: 'expired' })
    } finally { vi.useRealTimers() }
  })

  it('distinguishes a same-count replacement between pages from exhausting a stable list', async () => {
    entries = [1, 2, 3].map(n => ({ n, at: '2026-12-19T0' + (9 - n) + ':00:00Z', text: 'Entry ' + n }))
    mocks.news.mockImplementation(async (_tx, input) => news(input, { counts: [
      { day: '2026-12-19', kind: 'note', state: 'valid', count: 3, revision: input.after ? 'new' : 'old' },
    ] }))
    const first = await read({ requestedCount: 2 })
    entries[2] = { ...entries[2]!, n: 4, text: 'Late commit' }
    const second = await read({ requestedCount: 2, cursor: first.meta.continuation.token })
    expect(second.records.map(row => row.ref)).toEqual([ref(4)])
    expect(text(second)).toContain('changed between pages')
    expect(knowledgeView(envelope(second))!.source.limitations.join(' ')).toContain('restart the same read')
    expect(second.meta.coverage).toMatchObject({ has_more: false, complete_for_request: false, status: 'partial' })
  })

  it('qualifies an expired observation without hiding it', async () => {
    const rows = evidence()
    mocks.evidence.mockImplementation(async (...args: Parameters<typeof rows>) => {
      const result = await rows(...args)
      result.get(id(3))!.valid = false
      return result
    })
    const page = await read()
    expect(text(page)).toContain('observation, outside its stated validity')
    expect(knowledgeView(envelope(page))!.items.find(row => row.value.includes('Correction:'))?.title).toContain('outside its stated validity')
  })

  it('updates both presentations when the delivery check removes a previously authorized line', async () => {
    const page = await read()
    const kept = withoutRefused(envelope(page), new Set([id(5)]))!
    expect(JSON.stringify(kept)).not.toContain(id(5))
    expect(knowledgeView(kept)!.complete).toBe(false)
    const shown = changeOverviewMarkdown(kept)!
    expect(shown).not.toContain('Old: ')
    expect(shown).toContain('1 not released by the source check')
    expect(shown).not.toContain('Every entry')
  })

  it.each(['direct', 'sdk'])('carries successive delivery exclusions through the broker-owned cursor (%s)', async mode => {
    entries = [1, 2, 3, 4, 5, 6, 7].map(n => ({ n, at: '2026-12-19T0' + (9 - n) + ':00:00Z', text: 'Entry ' + n }))
    mocks.news.mockImplementation(async (_tx, input) => news(input))
    mocks.evidence.mockImplementation(evidence(mode === 'direct' ? [1] : []))
    const turn = { tenantId, threadId: 'thread', sessionId: 'session', turnId: 'turn' }
    let saved: BrokerPagingState | null = null
    const next = () => executeBrokerPaging({
      request: { tenantId, requestedBy: userId, agentSessionRunId: 'run', chatThreadId: 'thread', toolBrokerSessionId: 'session',
        surface: 'chat', idempotencyKey: 'root', pageNext: !!saved, intent: { operation: 'read', entity: 'workspace',
          mode: 'read', result_level: 'preview', workspace: { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
            stores: ['development'], count: 3, date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-25T03:00:00Z' } } } },
      state: saved, judge: async () => { throw new Error('unexpected judgment') },
      read: async request => {
        const workspace = request.intent.workspace!
        const page = await read({ requestedCount: 3, cursor: 'continuation_token' in workspace ? workspace.continuation_token : undefined })
        return { broker_run_id: 'receipt', suggested_sources: [], result: { ...envelope(page), coverage: page.meta.coverage, warnings: [] } } as never
      },
      persist: async state => { saved = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state)))) },
    })
    await runWithChatTurnSnapshot(turn, async () => {
      const first = await next()
      const issued = (first.result.read_adapter_meta!.continuation.token)!
      const visible = JSON.parse(JSON.stringify(first.model_view))
      expect(JSON.stringify(visible)).not.toContain(issued)
      const refuse = (page: Record<string, unknown>, n: number) => withoutRefusedEntries(
        Object.assign(new Error('SDK_SOURCE_NOT_AUTHORIZED'), { entries: new Set([id(n)]) }), page)
      const kept = refuse(refuse(mode === 'direct' ? visible : refuse(visible.result, 1), 2), 3)
      expect(knowledgeView(mode === 'direct' ? kept.result as Record<string, unknown> : kept)!.items).toHaveLength(0)
      expect(JSON.stringify(saved)).toContain(issued)
      const beforeNext = saved
      const second = await next()
      expect(second.result.read_adapter_meta!.change_overview!.days[0]).toMatchObject({ shown: 3, unreleased: 3 })
      const last = await next()
      expect(last.result.read_adapter_meta!.change_overview!.days[0]).toMatchObject({ shown: 4, unreleased: 3 })
      expect(last.result.read_adapter_meta!.coverage).toMatchObject({ has_more: false, complete_for_request: false, status: 'partial' })
      expect(last.result.records).toMatchObject([{ ref: ref(7) }])
      expect(changeOverviewMarkdown(last.result as never)).toContain('3 not released by the source check')
      if (mode === 'sdk') {
        // After a process restart the signed source position survives. Delivery of its rows is unconfirmed.
        saved = beforeNext
        await runWithChatTurnSnapshot({ tenantId, threadId: 'thread', sessionId: 'session', turnId: 'turn' }, async () => {
          const resumed = await next()
          expect(resumed.result.records).toHaveLength(3)
          expect(resumed.result.read_adapter_meta!.change_overview!.days[0]!.shown).toBe(3)
          const end = await next()
          expect(end.result.read_adapter_meta!.coverage.complete_for_request).toBe(false)
          expect(changeOverviewMarkdown(end.result as never)).toContain('Earlier page delivery could not be verified')
        })
      }
    })
  })

  it('counts withdrawn entries separately even without a continuation', async () => {
    mocks.news.mockImplementation(async (_tx, input) => news(input, { counts: [
      ...news(input).counts, { day: '2026-12-19', kind: 'note', state: 'withdrawn', count: 1 },
    ] }))
    const page = await read()
    expect(text(page)).toContain('1 withdrawn')
    expect(knowledgeView(envelope(page))!.complete).toBe(false)
    expect(page.meta.coverage.complete_for_request).toBe(false)
  })

  it('covers the period in one read: release as the current note, newest days as lines, no next page', async () => {
    const page = await read(), shown = text(page)
    expect(page.meta.continuation.token).toBeNull()
    expect(page.meta.coverage).toMatchObject({ has_more: false, predicate_exhausted: true })
    expect(mocks.news).toHaveBeenCalledTimes(1)
    expect(mocks.evidence).toHaveBeenCalledTimes(1)
    expect(shown).toContain('[1] Release note dated')
    expect(shown).toContain('> Last line of the release.')
    expect(shown.indexOf('Release note dated')).toBeLessThan(shown.indexOf('Rule about thinking'))
    expect(shown).toContain('[2] noted 01:19 · decision attributed to the owner · Rule about thinking')
    expect(shown).not.toMatch(/Second sentence|candidate|Continue the same read|More available/)
    expect(shown.indexOf('### Friday, 2026-12-25')).toBeLessThan(shown.indexOf('### Tuesday, 2026-12-22'))
  })

  it('says that the running release of Demo-Hot has no note, and only there and then', async () => {
    const until = (to: string) => ({ dateRange: { from: '2026-12-01T00:00:00Z', to } }), now = until('2099-01-01T00:00:00Z')
    const missing = /Release c9e91743d9 has been running since 20\d\d-\d\d-\d\d \d\d:\d\d Vienna or earlier\. A release note about it is missing/
    try {
      expect(text(await read(now))).not.toMatch(missing)
      mocks.hot = true
      // The build is newer than the note, which names no release.
      const page = await read(now), shown = text(page)
      expect(shown).toMatch(missing)
      expect(shown.search(missing)).toBeLessThan(shown.indexOf('Release note dated'))
      expect(shown).toContain('Vienna, not about the running release')
      expect(shown).not.toMatch(/current release note in the visible chain|The entry above is current/)
      expect(knowledgeView(envelope(page))!.source.limitations.join(' ')).toMatch(missing)
      // A period that ended before this release began.
      expect(text(await read())).not.toMatch(missing)
      // The note names its release: that decides, whatever the times say.
      entries[0]!.text = 'Release-Stand: Demo-Hot runs Release c9e91743d9 now.\n- Release cc91370d6f was before.'
      expect(text(await read(now))).not.toMatch(missing)
      entries[0]!.text = 'Release-Stand: Demo-Hot runs Release cc91370d6f now.'
      mocks.build.build_time = '2026-12-20T02:30:00Z'
      expect(text(await read(now))).toMatch(missing)
      entries[0]!.text = 'Release-Stand without a name.'
      expect(text(await read(now))).not.toMatch(missing)
    } finally { mocks.hot = false; mocks.build.build_time = '2026-12-25T02:30:00Z' }
  })

  it('renders a short current release note as the current note, not as full text, and keeps replaced originals reachable as history', async () => {
    const note = 'Short current release note: the chat keeps one page for the whole period.'
    const tail = 'END OF THE HISTORICAL ORIGINAL.'
    const oldNote = 'Earlier release note: ' + 'word '.repeat(70) + tail
    entries = [
      { n: 1, at: '2026-12-25T02:11:00Z', text: note },
      { n: 2, at: '2026-12-22T09:19:00Z', text: oldNote, state: 'superseded', successor: 1 },
    ]
    mocks.news.mockReset().mockImplementation(async (_tx, input) => news(input, { release: input.after ? null : id(1) }))
    const page = await read(), shown = text(page)
    expect(shown).toContain('[1] Release note dated 2026-12-25 03:11:00 Vienna, current release note in the visible chain')
    expect(shown).toContain('> ' + note)
    expect(shown).toContain('The entry above is current within the visible chain of release notes, even when it is short. Replaced entries under it are history, not current evidence.')
    expect(shown).not.toMatch(/full text/i)
    expect(shown).toContain('historical, replaced by this entry: Atomic unit ')
    expect(shown).toContain('…')
    expect(shown).not.toContain(tail)
    const open = (recordRef: string) => createChatKnowledgeReader(db, { tenantId, actorId: userId, runId: 'run', userText: 'q' }, (() => { throw new Error('no search') }) as never)({
      domain: 'knowledge', readMode: 'detail', recordRef, tenantId, userId, answerContract: 'fact', count: 3 } as never, async () => { throw new Error('store reader') })
    const opened = await open(ref(2))
    expect(opened.records.map(row => row.ref)).toEqual([ref(1), ref(2)])
    expect(opened.records[1]?.title).toContain('Replaced entry, no longer valid')
    expect(opened.records[1]?.value).toBe(oldNote)
  })

  it('lists the five release notes before the current one and opens every older one by its handle', async () => {
    const day = (n: number) => '2026-12-' + String(25 - n).padStart(2, '0') + 'T02:00:00Z'
    entries = Array.from({ length: 10 }, (_, n) => ({ n: n + 1, at: day(n), text: 'Release of day ' + (25 - n) + ': ' + filler + '.', ...(n ? { state: 'superseded', successor: n } : {}) }))
    // The successor of the note of day 17 is not among the visible ones. What cannot be placed in the chain is not folded away.
    entries[8]!.successor = 99
    mocks.news.mockReset().mockImplementation(async (_tx, input) => news(input, { release: input.after ? null : id(1), replaced: entries.slice(1).map(entry => ({ id: id(entry.n), by: id(1) })) }))
    const page = await read(), sources = page.records.map(row => ({ tool: 'workspace_read', purpose: 'result', title: row.title, entity_type: 'atomic_unit', entity_id: row.ref, evidence_ids: [row.ref] }))
    const choices = createCitationChoices(), shown = changeOverviewMarkdown(envelope(page), choices.headings(sources as never))!
    const lines = shown.split('\n').filter(line => /release note:|replaced by this entry:|earlier release note/.test(line))
    expect(lines.at(-1)).toContain('historical, replaced by this entry: ')
    expect(lines.filter(line => line.includes('direct successor noted'))).toHaveLength(5)
    const [, count, signs] = /^- (\d+) earlier release notes?, noted 2026-12-1\d 03:00 to 2026-12-1\d 03:00, not listed\. Oldest first: (.+)\. Each opens by its handle\.$/.exec(lines[0]!)!
    expect(lines).toHaveLength(1 + 9 - Number(count))
    // Listed and folded together are the whole chain, and a folded one opens like a listed one.
    const oldest = signs!.split(/, | to /)[0]!
    expect(choices.resolve({ domain: 'knowledge', record_ref: oldest })).toEqual({ domain: 'knowledge', record_ref: ref(10) })
    expect(shown).not.toContain('Release of day 16')
    // Its words are not on the page either, where they would take the place of entries of the newest day.
    const stored = page.records[0]!.replaced as { ref: string; value?: string }[]
    expect(stored.filter(old => old.value)).toHaveLength(9 - Number(count))
    expect(stored).toHaveLength(9)
  })

  it('names a release by its number and still hides every longer address in its note', async () => {
    entries = [{ n: 1, at: '2026-12-25T02:11:00Z', text: 'Release 778c41c57a: 11 changes. Built from ' + 'a1'.repeat(20) + ' for user_id ' + id(7) + '.' }]
    mocks.news.mockReset().mockImplementation(async (_tx, input) => news(input, { release: input.after ? null : id(1) }))
    const shown = text(await read())
    expect(shown).toContain('> Release 778c41c57a: 11 changes. Built from [reference] for reference [reference].')
  })

  it('leads with the day an entry was first noted of a newer version', async () => {
    entries = [
      { n: 2, at: '2026-12-25T04:09:00Z', text: 'Finding of 21.12.2026 in clear words: ' + filler + '.' },
      { n: 3, at: '2026-12-21T19:51:00Z', text: 'Finding: ' + filler + '.', state: 'superseded', successor: 2 },
      { n: 4, at: '2026-12-25T03:00:00Z', text: 'Second wording of today: ' + filler + '.' },
      { n: 5, at: '2026-12-25T02:00:00Z', text: 'First wording of today: ' + filler + '.', state: 'superseded', successor: 4 },
    ]
    mocks.news.mockImplementation(async (_tx, input) => news(input))
    const shown = text(await read())
    expect(shown).toContain('[1] first noted 2026-12-21 20:51, this version 05:09 · observation · Finding of 21.12.2026')
    expect(shown).toContain('[2] noted 04:00 · observation · Second wording of today')
    expect(shown).toContain('its subject is from that day')
  })

  it('claims nothing about a release when it knows none', async () => {
    mocks.news.mockImplementation(async (_tx, input) => news(input))
    expect(text(await read())).not.toMatch(/Release note dated|current release note|in force/)
  })

  it('puts a replaced entry only under the one that a stored link names, and checks it again before the answer', async () => {
    const page = await read(), shown = text(page)
    expect(shown.match(/Wrong statement/g)).toHaveLength(1)
    expect(shown.indexOf('Correction:')).toBeLessThan(shown.indexOf('historical, replaced by this entry: Atomic unit 1, noted 2026-12-22 10:19 · Wrong statement'))
    expect(page.meta.source_refs).not.toContain(ref(4))
    const refs = directReadEvidence(JSON.stringify({ result: envelope(page) }))!.sourceRefs
    expect(refs).toContain('development:superseded:clear:' + id(4))
    expect(refs).toContain('development:observation:clear:' + id(3))
  })

  it('quotes a chain and a solved issue in full, opens the oldest beside the one that holds, and never claims one that is not there', async () => {
    const issue = { label: 'dev.issue', state: 'superseded' }
    entries = [
      { n: 1, at: '2026-12-22T12:00:00Z', text: 'Third version: ' + filler + '.', kind: 'fix', label: 'dev.issue' },
      { n: 2, at: '2026-12-22T11:00:00Z', text: 'Second version: ' + filler + '.', kind: 'fix', ...issue, successor: 1 },
      { n: 3, at: '2026-12-21T11:00:00Z', text: 'First version: ' + filler + '.', kind: 'fix', ...issue, successor: 2 },
      { n: 4, at: '2026-12-22T10:00:00Z', text: 'Repair: ' + filler + '.', kind: 'fix', label: 'dev.issue' },
      { n: 5, at: '2026-12-22T09:00:00Z', text: 'Problem: ' + filler + '.', kind: 'issue', ...issue, successor: 4 },
      { n: 6, at: '2026-12-22T08:00:00Z', text: 'Replaced elsewhere: ' + filler + '.', kind: 'fix', ...issue, successor: 99 },
    ]
    const by = new Map([[2, 1], [3, 1], [5, 4], [6, 99]])
    mocks.news.mockImplementation(async (_tx, input) => news(input, { replaced: [...by].map(([old, next]) => ({ id: id(old), by: id(next) })),
      counts: [{ day: '2026-12-22', kind: 'fix', state: 'valid', count: 2 }, { day: '2026-12-22', kind: 'fix', state: 'replaced', count: 3 },
        { day: '2026-12-21', kind: 'fix', state: 'replaced', count: 1 }] }))
    const page = await read(), shown = text(page)
    expect(page.records.map(row => ((row.replaced ?? []) as { ref: string }[]).map(old => old.ref))).toEqual([[ref(2), ref(3)], [ref(5)]])
    // The quoted ones are on the page. Only the one without its newer entry is left to count.
    expect(shown).toContain('Not listed: 1 replaced by a later entry.')
    expect(shown.match(/replaced by a later entry/g)).toHaveLength(1)
    const open = (recordRef: string) => createChatKnowledgeReader(db, { tenantId, actorId: userId, runId: 'run', userText: 'q' }, (() => { throw new Error('no search') }) as never)({
      domain: 'knowledge', readMode: 'detail', recordRef, tenantId, userId, answerContract: 'fact', count: 3 } as never, async () => { throw new Error('store reader') })
    for (const [old, holds] of [[3, 1], [2, 1], [5, 4]] as const) {
      const opened = await open(ref(old))
      expect(opened.records.map(row => row.ref)).toEqual([ref(holds), ref(old)])
      expect(JSON.stringify(opened.meta)).toContain('The first entry here holds instead of it.')
    }
    const alone = await open(ref(6))
    expect(alone.records.map(row => row.ref)).toEqual([ref(6)])
    expect(JSON.stringify(alone.meta)).toContain('cannot be shown here')
    expect(JSON.stringify(alone.meta)).not.toContain('The first entry here holds')
  })

  it('lists whole days only and counts the others with the way to them', async () => {
    const page = await read({ resultFits: (result: { records: unknown[] }) => result.records.length <= 4 }), shown = text(page)
    expect(shown).toContain('Every entry back to 2026-12-22 is a line, older days are counted.')
    expect(shown).toContain('| day | entries | observations |\n|---|---:|---:|\n| 2026-12-19 | 2 | 2 |')
    expect(shown).toContain('use the same read with only that day as date_range')
    expect(shown).not.toContain('Old: ')
    expect(page.meta.continuation.token).toBeNull()
  })

  it('continues a single day that is longer than a page and counts on', async () => {
    entries = Array.from({ length: 5 }, (_, i) => ({ n: 10 + i, at: '2026-12-19T0' + (9 - i) + ':00:00Z', text: 'Line ' + i + ': ' + filler + '.' }))
    mocks.news.mockImplementation(async (_tx, input) => news(input))
    const first = await read({ requestedCount: 3 })
    expect(text(first)).toContain('More lines of 2026-12-19 with page next.')
    expect(text(first)).toContain('Lists the first lines of 2026-12-19.')
    expect(text(first)).toContain('2 more of 5 entries')
    const next = await read({ requestedCount: 3, cursor: first.meta.continuation.token })
    expect([...first.records, ...next.records].map(row => row.ref)).toEqual(entries.map(entry => ref(entry.n)))
    expect(next.meta.continuation.token).toBeNull()
    expect(text(next)).toContain('Goes on with the lines of 2026-12-19.')
    expect(text(next)).not.toMatch(/more of|More lines|covers the whole period/)
  })

  it('names what the source check withheld and what was stored late, and tells a program the same', async () => {
    mocks.evidence.mockImplementation(evidence([3]))
    mocks.news.mockImplementation(async (_tx, input) => news(input, { earlier: { count: 8, from: '2026-11-19', to: '2026-11-30' } }))
    const page = await read(), shown = text(page)
    expect(shown).not.toMatch(/Correction:|Wrong statement/)
    expect(shown).toContain('| day | entries | observations | not released by the source check |')
    expect(shown).toContain('| 2026-12-22 | 1 | 1 | 1 |')
    expect(shown).toContain('8 entries about earlier events (2026-11-19 to 2026-11-30) were stored or corrected in this period.')
    const view = knowledgeView(envelope(page))!
    expect(view.source.limitations.join('\n')).toContain('8 entries about earlier events')
    expect(view.items.map(item => Object.keys(item).sort())).toEqual(view.items.map(() => ['observed_at', 'recorded_at', 'title', 'value']))
  })
})

it('shows verified release note successors in time order and never bridges a missing version', async () => {
  entries = [
    { n: 1, at: '2026-12-24T14:51:00Z', text: 'Current note with its complete text.\nLast detail.' },
    { n: 2, at: '2026-12-24T14:03:00Z', text: 'Intermediate release.', state: 'superseded', successor: 1 },
    { n: 3, at: '2026-12-24T11:59:00Z', text: 'Earlier change.', state: 'superseded', successor: 2 },
  ]
  mocks.news.mockImplementation(async (_tx, input) => news(input, {
    release: id(1), replaced: [2, 3].map(n => ({ id: id(n), by: id(1) })),
  }))
  mocks.evidence.mockImplementation(evidence())
  const page = await read(), shown = text(page)
  expect(shown).toContain('> Current note with its complete text.\n> Last detail.')
  expect(shown).toContain('noted 2026-12-24 12:59:00 Vienna · direct successor noted 2026-12-24 15:03:00 Vienna (Atomic unit 2)')
  expect(shown).toContain('noted 2026-12-24 15:03:00 Vienna · direct successor noted 2026-12-24 15:51:00 Vienna ([1])')
  expect(shown.indexOf('Earlier change.')).toBeLessThan(shown.indexOf('Intermediate release.'))
  const kept = withoutRefused(envelope(page), new Set([id(2)]))!
  expect(JSON.stringify(kept)).not.toContain(id(2))
  const filtered = changeOverviewMarkdown(kept)!
  expect(filtered).toContain('Earlier change.')
  expect(filtered).toContain('direct successor unverified')
  expect(filtered).not.toMatch(/Intermediate release|15:03|direct successor noted/)
  mocks.evidence.mockImplementation(evidence([2]))
  expect(text(await read())).not.toMatch(/Intermediate release|15:03|direct successor noted/)
})
