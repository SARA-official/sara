import { describe, expect, it, vi } from 'vitest'

import { CurrentStateReadAdapter, type CurrentStateWorkspaceReadInput } from './CurrentStateReadAdapter'
import type { KnowledgeAtomicReadResult } from './KnowledgeAtomicReadGateway'
import { buildReadAdapterResult, runReadAdapterWithDeadline } from './ReadAdapter'
import { toWorkspaceReadAdapterInput } from './workspaceReadRequest'
import { workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'

const db = {} as ConstructorParameters<typeof CurrentStateReadAdapter>[1]
const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const range = { from: '2026-12-14T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' }

const digestInput = {
  tenantId, userId, domain: 'current_state', answerContract: 'list',
  readMode: 'changes_digest', dateRange: range, stores: ['knowledge', 'development'], count: 3,
} as unknown as Extract<CurrentStateWorkspaceReadInput, { readMode: 'changes_digest' }>

function page(records: KnowledgeAtomicReadResult['records'], changesPage: KnowledgeAtomicReadResult['changesPage']): KnowledgeAtomicReadResult {
  return {
    records, changesPage, revision: 'fixture',
    examinedCount: changesPage?.examined_count ?? 0,
    omittedCount: (changesPage?.examined_count ?? 0) - records.length,
    participation: { considered: 0, without_units: 0, unresolved: 0 },
  }
}

const ref = (n: number) => `atomic_unit:70000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const at = (hour: number, minute = 0) =>
  `2026-12-20T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000000Z`
const source = (id: string) => ({
  source_ref: `email_message:80000000-0000-4000-8000-${id.padStart(12, '0')}`,
  source_state: 'available', role: 'origin', provenance: { origin: 'email', message_id: id },
})

const row = (n: number, recorded_at: string, label_key: string, extra: Record<string, unknown> = {}) => ({
  ref: ref(n), recorded_at, observed_at: recorded_at, valid_from: recorded_at, valid_until: null,
  status: 'active', label_key, subject_ref: 'user:10000000-0000-4000-8000-000000000001',
  value: { text: `content ${n}` }, qualifiers: { fields: {} }, sources: [] as unknown[], ...extra,
})
const devRow = (n: number, recorded_at: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  row(n, recorded_at, 'dev.finding', { qualifiers: { fields }, ...extra })

// The real owner window had 4576 knowledge and 4221 development candidates. The fixture
// reproduces the dominance of ledger/regression/disturbance noise in the newest rows while
// keeping product/knowledge changes and duplicates reachable behind it.
const knowledgeRows = [
  row(1, at(12, 30), 'chat.source_fact', { value: { text: 'same product fact' }, sources: [source('1')] }),
  row(2, at(11, 0), 'chat.user_asked', { value: { text: 'question without a linked source' }, sources: [] }),
  row(3, at(10, 30), 'chat.source_fact', { value: { text: 'same product fact' }, sources: [source('1')] }),
  row(4, at(9, 30), 'chat.confirmed_decision', { value: { text: 'decision in knowledge' }, sources: [source('2')] }),
  row(5, at(8, 0), 'chat.source_fact', { value: { text: 'another product fact' }, sources: [source('3')] }),
]
const developmentRows = [
  devRow(11, at(12, 0), { kind: 'stoerung', card: '21.5' }),
  devRow(12, at(11, 59), { kind: 'regression', card: '21.5' }),
  devRow(13, at(11, 58), { kind: 'attempt', card: '21.5' }),
  devRow(14, at(11, 57), { kind: 'regression', card: '21.6' }),
  row(15, at(10, 0), 'dev.decision', { qualifiers: { fields: {
    card: '21.42', kind: 'decision', author_kind: 'planner', author_form: 'planner' } },
    value: { text: 'card decision' }, sources: [source('4')] }),
  row(16, at(9, 0), 'dev.rule', { qualifiers: { fields: {
    card: '21.43', kind: 'rolenote', author_kind: 'owner', author_form: 'owner' } },
    value: { text: 'binding rule' }, sources: [source('5')] }),
  devRow(17, at(8, 0), { kind: 'acceptance', card: '21.44' }, { sources: [source('6')] }),
  devRow(18, at(7, 0), { kind: 'stoerung', card: '21.45' }),
]

function pagedReader(options: {
  knowledge?: { rows?: typeof knowledgeRows; candidates?: number; excluded?: number; examinedExtra?: (rows: typeof knowledgeRows, start: number) => number }
  development?: { rows?: typeof developmentRows; candidates?: number; examinedExtra?: (rows: typeof developmentRows, start: number) => number }
} = {}) {
  const knowledge = {
    rows: options.knowledge?.rows ?? knowledgeRows,
    candidates: options.knowledge?.candidates ?? 4576,
    excluded: options.knowledge?.excluded ?? 4221,
    examinedExtra: options.knowledge?.examinedExtra,
  }
  const development = {
    rows: options.development?.rows ?? developmentRows,
    candidates: options.development?.candidates ?? 4221,
    examinedExtra: options.development?.examinedExtra,
  }
  type Read = ConstructorParameters<typeof CurrentStateReadAdapter>[0]['read']
  const read = vi.fn(async (request: Parameters<Read>[0]): ReturnType<Read> => {
    if (request.tenantId !== tenantId) return page([], {
      candidate_count: 0, excluded_development_count: 0, examined_count: 0, has_more: false, cursor: null,
    })
    const isDevelopment = request.recentChanges?.development === true
    const fixture = isDevelopment ? development : knowledge
    const cursor = request.recentChanges?.cursor
    const start = cursor ? Number(cursor.replace('cursor-', '')) : 0
    const count = request.recentChanges?.count ?? 25
    const rows = fixture.rows.slice(start, start + count)
    const next = start + count < fixture.rows.length ? `cursor-${start + count}` : null
    const examined = rows.length + (fixture.examinedExtra?.(rows, start) ?? 0)
    return page(rows as KnowledgeAtomicReadResult['records'], {
      candidate_count: fixture.candidates,
      excluded_development_count: isDevelopment ? 0 : knowledge.excluded,
      examined_count: examined, has_more: next !== null, cursor: next,
    })
  })
  return { read, adapter: new CurrentStateReadAdapter({ read }, db) }
}

describe('current_state.changes_digest (Was ist neu?)', () => {
  it('retains the first read boundary for each store separately across page next', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-20T13:00:00Z'))
      const { adapter } = pagedReader()
      const first = await adapter.read(digestInput)
      vi.setSystemTime(new Date('2026-12-20T13:05:00Z'))
      const next = await adapter.read({ ...digestInput, cursor: first.meta.continuation.token! })
      const expected = { cut: '2026-12-20T13:00:00.000Z',
        observed: { from: range.from, to: '2026-12-20T13:00:00.000Z' }, pending: { from: '2026-12-20T13:00:00.000Z', to: range.to } }
      for (const result of [first, next]) {
        expect(result.meta).toMatchObject({ digest: { window: range, timing_by_store: { knowledge: expected, development: expected } } })
        expect(result.meta.coverage.complete_for_request).toBe(false)
      }
      vi.setSystemTime(new Date('2026-12-22T13:00:00Z'))
      await expect(adapter.read({ ...digestInput, cursor: first.meta.continuation.token! })).rejects.toMatchObject({ code: 'stale_cursor' })
    } finally { vi.useRealTimers() }
  })

  it('uses one development scan per digest, rechecking an overlapping source page on resume', async () => {
    const { read } = pagedReader()
    const direct = vi.fn(async () => { throw new Error('unexpected plain read') })
    const scans: Array<Array<string | undefined>> = []
    const adapter = new CurrentStateReadAdapter({
      read: direct,
      async withDevelopmentChangeScan(scope, consume) {
        expect(scope).toMatchObject({ tenantId, userId, dateRange: range, count: 3 })
        const cursors: Array<string | undefined> = []
        scans.push(cursors)
        return consume(cursor => {
          cursors.push(cursor)
          return read({ tenantId, userId, section: 'recent_changes',
            recentChanges: { ...range, count: 3, development: true, exclusiveEnd: true, cursor } })
        })
      },
    }, db)
    const input = { ...digestInput, stores: ['development'] as ['development'],
      resultFits: (page: { records: unknown[] }) => page.records.length <= 1 }
    const first = await adapter.read(input)
    const next = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(first.records).toMatchObject([{ read: { record_ref: ref(15) } }])
    expect(next.records).toMatchObject([{ read: { record_ref: ref(16) } }])
    expect(scans).toEqual([[undefined, 'cursor-3'], ['cursor-3', 'cursor-6']])
    expect(first.meta.coverage).toMatchObject({ examined_count: 5, has_more: true, negative_claims_allowed: false })
    expect(next.meta.coverage).toMatchObject({ examined_count: 1, has_more: true, negative_claims_allowed: false })
    expect(direct).not.toHaveBeenCalled()
  })

  it('counts entries that were never loaded, keeps them across a withheld unit, and resumes exactly behind them', async () => {
    const signal = developmentRows.filter(row => row.label_key !== 'dev.finding')
    const read = vi.fn(async () => page(signal as never, {
      candidate_count: 20, excluded_development_count: 0, examined_count: signal.length + 1, has_more: false, cursor: null,
      skipped: { before: [{ id: 'withheld', skipped: { attempt: 2 } },
        ...signal.map((row, i) => ({ id: row.ref.replace('atomic_unit:', ''), skipped: i ? { ledger: 1 } : { attempt: 1 } }))],
      tail: { stoerung: 4 } },
    } as never))
    const adapter = new CurrentStateReadAdapter({ read }, db)
    const input = { ...digestInput, count: 25, stores: ['development'] as ['development'] }
    const all = await adapter.read(input)
    expect((all.meta as any).digest).toMatchObject({ noise: { attempt: 3, ledger: signal.length - 1, stoerung: 4 },
      totals: { candidates: 20, scanned: signal.length + 3 + signal.length - 1 + 4 } })
    const first = await adapter.read({ ...input, count: 1 })
    expect((first.meta as any).digest.noise).toEqual({ attempt: 3 })
    const next = await adapter.read({ ...input, count: 1, cursor: first.meta.continuation.token! })
    expect((next.meta as any).digest.noise).toEqual(expect.objectContaining({ ledger: 1 }))
    expect(next.records[0]).not.toHaveProperty('skipped')
  })

  it('delivers the newest entries with their position when a later source page passes the time limit', async () => {
    const rows = [...developmentRows.slice(4, 6), developmentRows[0]!, developmentRows[1]!, developmentRows[6]!]
    const paged = pagedReader({ development: { rows } }).read
    let hanging = 0
    const adapter = new CurrentStateReadAdapter({ read: async request => {
      if (request.recentChanges?.cursor) { hanging++; return new Promise(() => {}) }
      return paged(request)
    } }, db)
    const result = await runReadAdapterWithDeadline<Record<string, unknown>>({ timeoutMs: 200,
      emptyResult: buildReadAdapterResult({ records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
        negativeClaimsAllowed: false, authority: { entity: 'current_state', source_of_truth: 'fixture', tenant_scoped: true,
          read_path: 'canonical_domain_service' }, queryShape: 'current_state.deadline_unserved', answerContract: 'list' }),
      read: signal => adapter.read({ ...digestInput, stores: ['development'], count: 4, signal }) })
    expect(hanging).toBe(1)
    expect(result.records.map(row => (row.read as { record_ref: string }).record_ref)).toEqual([ref(15), ref(16)])
    expect(result.meta.continuation.token).toEqual(expect.any(String))
    expect(result.meta.read_outcome?.status).toBe('deadline')
  })

  it('reads development by event time, states later stored entries once and names their read path', async () => {
    const { read } = pagedReader()
    const requests: unknown[] = []
    const adapter = new CurrentStateReadAdapter({ read: async request => {
      requests.push(request.recentChanges?.eventClock)
      const result = await read(request)
      return { ...result!, changesPage: { ...result!.changesPage!, ...(request.recentChanges?.cursor ? {} : { backdated_count: 257 }) } }
    } }, db)
    const input = { ...digestInput, stores: ['development'] as ['development'] }
    const digest = await adapter.read(input)
    const notes = digest.meta.limitations.filter(note => note.includes('257'))
    expect(notes).toEqual([expect.stringMatching(/before this window.*stored again or corrected.*read_mode changes/)])
    expect(new Set(requests)).toEqual(new Set([true]))
    requests.length = 0
    await adapter.read({ ...input, readMode: 'changes' } as never)
    expect(new Set(requests)).toEqual(new Set([undefined]))
  })

  it('curates 4576/4221 candidates with dedupe, recency, categories, noise separation and source/provenance', async () => {
    const { adapter } = pagedReader()
    const result = await adapter.read(digestInput)
    const entries = result.records as Array<Record<string, any>>

    // Noise is not returned as a product/knowledge change, but counted and explicitly linked to
    // the raw stream. The three newest signal entries are returned, deduplicated and ranked.
    expect(entries.map(entry => entry.read.record_ref)).toEqual([ref(15), ref(1), ref(2)])
    expect(entries.map(entry => entry.category)).toEqual(['decision', 'knowledge', 'knowledge'])
    expect(entries.every(entry => entry.category_group === 'product_knowledge')).toBe(true)
    expect(entries.some(entry => entry.label === 'dev.finding' &&
      ['stoerung', 'regression', 'attempt'].includes(entry.kind))).toBe(false)

    const meta = result.meta as Record<string, any>
    expect(meta.coverage).toMatchObject({ has_more: true, negative_claims_allowed: false })
    expect(meta.stores).toMatchObject({
      knowledge: { candidate_count: 4576, excluded_development_count: 4221, returned_so_far: 3, done: false },
      development: { candidate_count: 4221, returned_so_far: 5, done: false },
    })
    expect(meta.digest).toMatchObject({
      view: 'whats_new',
      window: range,
      selected_stores: ['knowledge', 'development'],
      totals: { candidates: 8797, scanned: 8, signal: 3, noise: 4, duplicates: 1, source_missing: 1 },
      categories: { decision: 1, knowledge: 2 },
      noise: { stoerung: 1, regression: 2, attempt: 1 },
      raw_stream: {
        domain: 'current_state', read_mode: 'changes', answer_contract: 'list',
        date_range: range, stores: ['knowledge', 'development'], count: 3,
      },
    })
    expect(meta.continuation.token).toEqual(expect.any(String))
    expect(meta.continue).toMatchObject({
      domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
      date_range: range, stores: ['knowledge', 'development'], count: 3, page: 'next',
    })
    expect(meta.limitations).toEqual(expect.arrayContaining([
      expect.stringMatching(/noise/i),
      expect.stringMatching(/source/i),
      expect.stringMatching(/read_mode=changes/),
    ]))

    // Linked source keeps provenance; a missing source link is named on the entry instead of
    // dropping the entry or silently omitting the gap.
    expect(entries[1]!.source).toMatchObject({
      status: 'linked',
      read: { domain: 'knowledge', read_mode: 'detail', record_ref: ref(1), answer_contract: 'fact' },
      links: [expect.objectContaining({ source_ref: expect.stringContaining('email_message:'), provenance: expect.anything() })],
    })
    expect(entries[2]!.source).toMatchObject({
      status: 'missing', reason_code: 'SOURCE_LINK_MISSING',
      read: { domain: 'knowledge', read_mode: 'detail', record_ref: ref(2), answer_contract: 'fact' },
    })
    expect(entries[2]!.source.links).toEqual([])
  })

  it('keeps every signal entry reachable through continuation and the raw noise stream reachable through the existing changes selector', async () => {
    const { adapter, read } = pagedReader()
    const seen: string[] = []
    let current: CurrentStateWorkspaceReadInput = digestInput
    let pages = 0
    let finalMeta: Record<string, any> | undefined
    for (;;) {
      const result = await adapter.read(current)
      pages++
      for (const entry of result.records as Array<Record<string, any>>) seen.push(entry.read.record_ref)
      finalMeta = result.meta as Record<string, any>
      const token = finalMeta.continuation.token
      if (!token) break
      current = { ...digestInput, cursor: token } as CurrentStateWorkspaceReadInput
    }
    expect(pages).toBeGreaterThan(1)
    expect([...seen].sort()).toEqual([ref(1), ref(2), ref(4), ref(5), ref(15), ref(16), ref(17)].sort())
    expect(new Set(seen).size).toBe(seen.length)
    expect(finalMeta?.coverage).toMatchObject({ has_more: false })
    expect(finalMeta?.digest.raw_stream).toMatchObject({ read_mode: 'changes' })
    expect(read).toHaveBeenCalled()

    const rawInput = toWorkspaceReadAdapterInput({
      workspace: { ...finalMeta!.digest.raw_stream, date_range: range },
      tenantId, userId,
    }) as CurrentStateWorkspaceReadInput
    expect(rawInput).toMatchObject({ readMode: 'changes', dateRange: range, stores: ['knowledge', 'development'] })
    const raw = await adapter.read({ ...rawInput, count: 5 })
    expect(raw.records.some(entry => entry.store === 'development' && entry.label === 'dev.finding' &&
      ['stoerung', 'regression', 'attempt'].includes(String(entry.kind)))).toBe(true)
    expect(raw.meta.coverage).toMatchObject({ has_more: true })
  })

  it('binds continuations to tenant, actor, window, stores and count and never adds a cross-tenant or withheld row', async () => {
    const { adapter, read } = pagedReader({
      knowledge: { examinedExtra: rows => (rows.length ? 2 : 0) },
      development: { examinedExtra: rows => (rows.length ? 1 : 0) },
    })
    const first = await adapter.read(digestInput)
    const meta = first.meta as Record<string, any>
    expect(meta.stores.knowledge.not_admitted_count).toBe(2)
    expect(meta.stores.development.not_admitted_count).toBe(1)
    expect(meta.limitations).toEqual(expect.arrayContaining([expect.stringMatching(/not establish absence/i)]))

    const foreign = { ...digestInput, tenantId: '00000000-0000-4000-8000-000000000002' } as CurrentStateWorkspaceReadInput
    const empty = await adapter.read(foreign)
    expect(empty.records).toEqual([])
    expect((empty.meta as Record<string, any>).digest.totals.candidates).toBe(0)
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: foreign.tenantId }))

    const before = read.mock.calls.length
    for (const patch of [
      { tenantId: foreign.tenantId },
      { userId: '10000000-0000-4000-8000-000000000002' },
      { dateRange: { ...range, to: '2026-12-22T00:00:00.000Z' } },
      { stores: ['knowledge'] },
      { count: 4 },
    ]) {
      await expect(adapter.read({ ...digestInput, ...patch, cursor: meta.continuation.token } as CurrentStateWorkspaceReadInput))
        .rejects.toMatchObject({ field: 'continuation_token', code: 'stale_cursor' })
    }
    expect(read.mock.calls.length).toBe(before)

    // Every source call keeps the authenticated tenant/actor; db is an empty object, so any new
    // direct query or infrastructure outside the existing change source would fail here.
    expect(read.mock.calls.every(([request]) => typeof request.tenantId === 'string' && typeof request.userId === 'string'))
      .toBe(true)
    expect(meta.digest.raw_stream).toBeDefined()
  })

  it('preserves source state and provenance including unavailable sources and still links missing read selectors', async () => {
    const unavailable = [
      row(1, at(12, 30), 'chat.source_fact', { value: { text: 'unavailable source' },
        sources: [{ ...source('9'), source_state: 'no_longer_available' }] }),
      row(2, at(12, 0), 'chat.source_fact', { value: { text: 'missing source' }, sources: [] }),
    ]
    const { adapter } = pagedReader({ knowledge: { rows: unavailable }, development: { rows: [] } })
    const result = await adapter.read({ ...digestInput, stores: ['knowledge'], count: 2 } as CurrentStateWorkspaceReadInput)
    const entries = result.records as Array<Record<string, any>>
    expect(entries).toHaveLength(2)
    expect(entries[0]!.source).toMatchObject({ status: 'linked', links: [
      expect.objectContaining({ source_ref: expect.stringContaining('email_message:'), source_state: 'no_longer_available' }),
    ] })
    expect(entries[1]!.source).toMatchObject({ status: 'missing', reason_code: 'SOURCE_LINK_MISSING',
      read: { record_ref: ref(2) } })
  })

  it('is accepted by the canonical workspace_read schema and maps to the existing current-state adapter', () => {
    const request = {
      domain: 'current_state', answer_contract: 'list', read_mode: 'changes_digest',
      date_range: range, stores: ['knowledge', 'development'], count: 25,
    }
    expect(workspaceReadSingleSchema.safeParse(request).success).toBe(true)
    const mapped = toWorkspaceReadAdapterInput({
      workspace: workspaceReadSingleSchema.parse(request) as never, tenantId, userId,
    })
    expect(mapped).toMatchObject({
      domain: 'current_state', readMode: 'changes_digest', dateRange: range,
      stores: ['knowledge', 'development'], count: 25,
    })
    expect(workspaceReadSingleSchema.safeParse({ ...request, count: 26 }).success).toBe(false)
  })
})

it('stops at the first full source page and resumes its unserved prefix without skipping signals', async () => {
  const { adapter, read } = pagedReader({ development: { candidates: 6, rows: [
    devRow(31, at(11), { kind: 'decision' }),
    devRow(32, at(10), { kind: 'stoerung' }),
    devRow(33, at(9), { kind: 'decision' }),
    devRow(34, at(8), { kind: 'decision' }),
    devRow(35, at(7), { kind: 'decision' }),
    devRow(36, at(6), { kind: 'decision' }),
  ] } })
  const input = { ...digestInput, stores: ['development' as const],
    resultFits: (value: { records: unknown[] }) => value.records.length <= 1 }
  const first = await adapter.read(input)
  expect(first.records).toHaveLength(1)
  expect(read).toHaveBeenCalledTimes(1)
  expect(first.meta.coverage.has_more).toBe(true)
  const next = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
  expect(next.records[0]).toMatchObject({ read: { record_ref: ref(33) } })
})

it('accounts for previously withheld candidates once across a resumed source page', async () => {
  const { adapter } = pagedReader({ development: { candidates: 6, rows: [
    devRow(41, at(11), { kind: 'decision' }), devRow(42, at(10), { kind: 'decision' }),
    devRow(43, at(9), { kind: 'decision' }), devRow(44, at(8), { kind: 'decision' }),
  ], examinedExtra: () => 1 } })
  const input = { ...digestInput, count: 2, stores: ['development' as const] }
  const first = await adapter.read(input)
  expect(first.meta.coverage.examined_count).toBe(3)
  expect(first.meta).toMatchObject({ digest: { totals: { remaining_candidates: 3 } } })
  const last = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
  expect(last.meta.coverage.examined_count).toBe(3)
  expect(last.meta).toMatchObject({ stores: { development: { not_admitted_count: 2 } },
    digest: { totals: { remaining_candidates: 0 }, remaining_candidates_by_store: { development: 0 } } })
  expect(last.meta.continuation.token).toBeNull()
})
