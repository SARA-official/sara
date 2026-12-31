import { sql, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type Transaction } from 'kysely'
import { expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { readKnowledgeDeliveryIndex } from '../../services/read-adapters/KnowledgeDeliveryIndex'
import { developmentChangeScan, readKnowledgeCandidates, readKnowledgePayloads } from './atomicUnitKnowledge'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
// Use the original predicate without loading contact gateways that import AtomicUnitRepository during initialization.
vi.mock('../../services/atomic-units/ExactMailContextSource', () => import('./atomicUnitExactMail'))

it.each([false, true])('reads distinct development payloads and restores each head in order (missing: %s)', async missing => {
  const first = '70000000-0000-4000-8000-000000000001'
  const second = '70000000-0000-4000-8000-000000000002'
  const selected = [
    { id: first, head_id: 'a', exposure_state: 'contested' },
    { id: second, head_id: 'b', exposure_state: 'active' },
    { id: first, head_id: 'c', exposure_state: 'contested' },
  ]
  const encrypted = { id: first, value_ciphertext: Buffer.from([0, 255]), qualifiers_ciphertext: Buffer.from([1, 2]) }
  const plain = { id: second, qualifiers_json: { fields: { role: 'planner' } } }
  let gap: string | null | undefined
  let interrupted = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    if (query.sql.includes('public.knowledge_delivery_revision')) {
      expect(query.sql).toContain('index_revision <> source_revision')
      expect(query.sql).toContain('next_validity_change_at <= statement_timestamp()')
      return { rows: gap === undefined ? [] : [{ gap }] }
    }
    if (query.sql.includes('LEFT JOIN object_ref dev_subject')) {
      expect(query.sql).toContain('dev_subject.no_ai_usage = false')
      return { rows: selected.map(row => ({ ...row, binding_candidate: row.id === first,
        development_subject_type: 'dev_topic' })) }
    }
    if (query.sql.includes('SELECT ranked.id')) {
      if (query.sql.includes('matched_vectors AS MATERIALIZED')) {
        expect(query.sql.includes('atomic_unit_dev_literal_units_v1')).toBe(gap === null)
        expect(query.parameters).toContainEqual([first, second])
      } else {
        expect(query.sql).toContain('atomic_unit_dev_binding_vocabulary_v1')
        expect(query.sql).toContain('atomic_unit_dev_lexical_counts_v2')
        expect(query.parameters.filter(Array.isArray)).toEqual([[second], [first]])
      }
      expect(query.sql).not.toContain('u.value_json')
      return { rows: [{ id: first, lexical_score: 2, lexical_word_match: true }] }
    }
    if (!query.sql.includes('development_knowledge_candidates_v5')) return { rows: selected }
    expect(query.parameters).toContainEqual([first, second])
    if (query.sql.includes('AS topic_pin_header')) {
      expect(query.sql.includes('AS topic_prefix_match')).toBe(gap === null)
      expect(query.sql.includes('trigram_candidates AS MATERIALIZED')).toBe(gap !== null)
      expect(query.sql).not.toContain('AS topic_lexemes')
      if (interrupted) throw new Error('interrupted snapshot')
    }
    return { rows: missing ? [plain] : [plain, encrypted] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const trx = db as Transaction<Database>
    const context: Parameters<typeof readKnowledgeCandidates>[1] = {
      input: { tenantId: '00000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000001',
        category: 'dev', developmentRelevance: { role: 'planner', objects: [] } },
      querySearch: true, query: 'memory', aboutMe: false, mailPerson: false, subject: null,
      subjectRefs: [], linkedUnitIds: [], changePosition: null,
    }
    const result = readKnowledgeCandidates(trx, context)
    if (missing) {
      await expect(result).rejects.toThrow('KNOWLEDGE_CANDIDATE_CONTENT_MISSING: 1 of 2')
    } else {
      const canonical = (await result).rows
      expect(canonical).toEqual([
        { ...encrypted, ...selected[0] }, { ...plain, ...selected[1] }, { ...encrypted, ...selected[2] },
      ])
      const read = () => readKnowledgeDeliveryIndex(trx, { ...context, developmentPrefixOnly: 'topic' })
      gap = null
      interrupted = true
      await expect(read()).rejects.toThrow('interrupted snapshot')
      interrupted = false
      for (gap of ['index revision mismatch', undefined, 'validity boundary passed', null]) {
        const delivery = await read()
        expect(delivery.gap).toBe(gap === undefined ? 'missing revision' : gap)
        expect(delivery.candidates.rows).toEqual(canonical)
        const direct = await readKnowledgeDeliveryIndex(trx, {
          ...context, input: { ...context.input, developmentRelevance: undefined }, developmentTextRankOnly: 'sentence',
        })
        expect(direct.candidates.rows.map(row => [row.head_id, row.lexical_score])).toEqual([['a', 2], ['b', 0], ['c', 2]])
      }
      const history = await readKnowledgeDeliveryIndex(trx, {
        ...context, input: { ...context.input, sourceState: 'inactive' },
      })
      expect(history.candidates.rows.map(row => [row.head_id, row.lexical_score])).toEqual([['a', 2], ['b', 0], ['c', 2]])
    }
  } finally { await db.destroy() }
})

it('Drains all distinct payload IDs across complete pages and a partial page', async () => {
  const ids = Array.from({ length: 205 }, (_, i) => `70000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const pages: string[][] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    const page = query.parameters.find(Array.isArray) as string[]
    pages.push(page)
    return { rows: page.map(id => ({ id })) }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const rows = await readKnowledgePayloads(db as Transaction<Database>,
      '00000000-0000-4000-8000-000000000001', [...ids, ids[0]!])
    expect(pages.map(page => page.length)).toEqual([100, 100, 5])
    expect(rows.map(row => row.id)).toEqual(ids)
  } finally { await db.destroy() }
})

it('does not evaluate derived chat-note sources in the broad candidate read, but keeps them on narrowed payload reads', async () => {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const trx = db as Transaction<Database>
    await readKnowledgeCandidates(trx, {
      input: { tenantId: '00000000-0000-4000-8000-000000000001',
        userId: '10000000-0000-4000-8000-000000000001', section: 'current' },
      querySearch: true, query: 'test', aboutMe: false, mailPerson: false, subject: null,
      subjectRefs: [], linkedUnitIds: [], changePosition: null,
    })
    const broad = queries.find(query => query.sql.includes('visible_units AS MATERIALIZED'))
    expect(broad).toBeDefined()
    // S83 stays on the broad read. The derived note-source predicate is rejected here and
    // runs only on the admitted chat-note candidates in the gateway batch.
    expect(broad!.sql).toContain('public.atomic_unit_sara_hidden_v1')
    expect(broad!.sql).not.toContain('atomic_unit_derivation_source')
    expect(broad!.sql).not.toContain('WITH note AS (')

    queries.length = 0
    await readKnowledgePayloads(trx, '00000000-0000-4000-8000-000000000001',
      ['70000000-0000-4000-8000-000000000001'])
    const narrowed = queries.find(query => query.sql.includes('atomic_unit_derivation_source'))
    expect(narrowed).toBeDefined()
    expect(narrowed!.sql).toContain('WITH note AS (')
  } finally { await db.destroy() }
})

it('keeps the complete development count while projecting only the resumed keyset and its lookahead', async () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const ids = ['70000000-0000-4000-8000-000000000002', '70000000-0000-4000-8000-000000000001']
  const position = { at: '2026-11-02T10:00:00.000001Z', id: '70000000-0000-4000-8000-000000000003' }
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('AS page_ids')) return { rows: [{ candidate_count: '31', page_ids: ids }] }
    if (query.sql.includes('head.head_id, head.head_version')) return { rows: ids.map(id => ({
      id, change_cursor_at: position.at, __sara_keyset_cursor: JSON.stringify([position.at, id]),
    })) }
    return { rows: [{ mode: 'bulk', ids: null, edges: null }] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const page = await db.transaction().execute(trx => readKnowledgeCandidates(trx, {
      input: { tenantId, userId: '10000000-0000-4000-8000-000000000001', section: 'recent_changes',
        recentChanges: { development: true, exclusiveEnd: true, count: 1,
          from: '2026-11-01T00:00:00Z', to: '2026-11-03T00:00:00Z' } },
      querySearch: true, query: '', aboutMe: false, mailPerson: false, subject: null,
      subjectRefs: [], linkedUnitIds: [], changePosition: position,
    }))
    expect(page).toMatchObject({ candidateCount: 31, excludedDevelopmentCount: 0, rows: [{ id: ids[0] }] })
    expect(page.next).toBeTruthy()
    const census = queries.find(query => query.sql.includes('AS page_ids'))!
    expect(census.parameters).toEqual(expect.arrayContaining([position.at, position.id, 2]))
    expect(census.sql).not.toContain('atomic_unit_assessment')
    expect(queries.find(query => query.sql.includes('head.head_id, head.head_version'))!.parameters).toContainEqual(ids)
  } finally { await db.destroy() }
})

it('orders dated development entries by their event only for the digest and counts those stored later', async () => {
  const run = async (eventClock?: true, changePosition: { at: string; id: string } | null = null) => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('AS page_ids')) return { rows: [{ candidate_count: '4', page_ids: [] }] }
      if (query.sql.includes('AS count')) return { rows: [{ count: '257' }] }
      return { rows: [{ mode: 'bulk', ids: null, edges: null }] }
    } }) as never
    const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      const page = await db.transaction().execute(trx => readKnowledgeCandidates(trx, {
        input: { tenantId: '00000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000001',
          section: 'recent_changes', recentChanges: { development: true, exclusiveEnd: true, eventClock, count: 1,
            from: '2026-12-20T00:00:00Z', to: '2026-12-25T00:00:00Z' } },
        querySearch: true, query: '', aboutMe: false, mailPerson: false, subject: null,
        subjectRefs: [], linkedUnitIds: [], changePosition,
      }))
      return { page, window: queries.find(query => query.sql.includes('AS page_ids'))! }
    } finally { await db.destroy() }
  }
  const digest = await run(true)
  expect(digest.window.sql).toContain('THEN u.observed_at ELSE COALESCE(lifecycle.created_at,u.created_at) END AS changed_at')
  expect(digest.window.parameters).toContainEqual(['dev.owner_statement', 'dev.decision', 'dev.finding'])
  expect(digest.page.backdatedCount).toBe(257)
  // Counted once, on the first page.
  expect((await run(true, { at: '2026-12-23T00:00:00Z', id: '70000000-0000-4000-8000-000000000003' })).page.backdatedCount).toBeUndefined()
  // The raw changes read keeps storage time, so corrected entries stay reachable there.
  const raw = await run()
  expect(raw.window.sql).not.toContain('u.observed_at')
  expect(raw.page.backdatedCount).toBeUndefined()
})

it('keeps only the lookahead between development source pages and reports the full census after the last key', async () => {
  const commands: string[] = []
  const batches = [['a', 'b', 'c'], ['d', 'e'], [], [null]]
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    commands.push(query.sql.trim().replace(/\s+/gu, ' '))
    return { rows: query.sql.startsWith('FETCH') ? batches.shift()!.map(id => ({ id, candidate_count: '57' })) : [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const changes = sql`WITH changes AS (SELECT id, changed_at FROM sample)`
    const after = sql`WHERE (changed_at, id) < (${'2026-12-01'}::timestamptz, ${'key'}::uuid)`
    const next = developmentChangeScan(db as Transaction<Database>)
    expect(await next(changes, after, 2)).toEqual({ candidate_count: '57', page_ids: ['a', 'b', 'c'] })
    expect(await next(changes, after, 2)).toEqual({ candidate_count: '57', page_ids: ['c', 'd', 'e'] })
    expect(await next(changes, after, 2)).toEqual({ candidate_count: '57', page_ids: ['e'] })
    await expect(next(changes, after, 2)).rejects.toThrow('CHANGE_CONTINUATION_DID_NOT_ADVANCE')
    expect(commands).toEqual([expect.stringContaining('WHERE (changed_at, id) < ($1::timestamptz, $2::uuid)'),
      'FETCH FORWARD 3 FROM development_changes', 'FETCH FORWARD 2 FROM development_changes',
      'FETCH FORWARD 2 FROM development_changes'])
    const exhausted = developmentChangeScan(db as Transaction<Database>)
    expect(await exhausted(changes, after, 2)).toEqual({ candidate_count: '57', page_ids: [] })
    // The digest counts noise from the keys. Only the shown entries and one lookahead are handed on for loading.
    batches.push(['n1', 'a', 'n2', 'n3', 'b', 'n4', 'c', 'n5'], ['n6', 'n7'])
    commands.length = 0
    const digest = developmentChangeScan(db as Transaction<Database>)
    const noise = async (ids: string[]) => new Map(ids.filter(id => id.startsWith('n'))
      .map(id => [id, id === 'n3' ? 'ledger' : 'attempt'] as const))
    expect(await digest(changes, after, 2, noise)).toEqual({ candidate_count: '57', page_ids: ['a', 'b', 'c'],
      skipped: [{ id: 'a', skipped: { attempt: 1 } }, { id: 'b', skipped: { attempt: 1, ledger: 1 } }], tail: {} })
    expect(await digest(changes, after, 2, noise)).toEqual({ candidate_count: '57', page_ids: ['c'],
      skipped: [{ id: 'c', skipped: { attempt: 1 } }], tail: { attempt: 3 } })
    expect(commands.filter(command => command.startsWith('FETCH'))).toEqual(
      ['FETCH FORWARD 8 FROM development_changes', 'FETCH FORWARD 8 FROM development_changes'])
  } finally { await db.destroy() }
})
