import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import { BackgroundWorkReadAdapter, readBackgroundMessages } from './BackgroundWorkReadAdapter'
import { encodeReadCursor, readCursorBinding } from './ReadAdapter'
import { decodeChatTranscriptContinuation } from '../retrieval/ChatReadGatewayService'
import { metadataMap } from '../../ai-employees/canonical/tools/metadata'
import { chatToolModelView } from '../../ai-employees/canonical/runtime/chatToolModelView'
import { fixedChatToolSchemas } from '../../ai-employees/canonical/runtime/toolSchemaProjection'

const tenantId = '81000000-0000-4000-8000-000000000001'
const userId = '18000000-0000-4000-8000-000000000001'
const otherUser = '18000000-0000-4000-8000-000000000002'
const sessionId = '62000000-0000-4000-8000-000000000001'
const threadId = '63000000-0000-4000-8000-000000000001'
const archivedThreadId = '63000000-0000-4000-8000-000000000003'
const settings = { schema: 'sara.proactive.settings.v1', enabled: true, interval_minutes: 30,
  thread_id: threadId, session_id: sessionId, agent_id: '65000000-0000-4000-8000-000000000001' }
const scope = { tenantId, userId, count: 2 }
const originalJwt = process.env.JWT_SECRET
afterEach(() => { process.env.JWT_SECRET = originalJwt })

type Message = { id: string; at: string; content: string; role: string; semantic: string;
  deleted: boolean; superseded: boolean; ai: boolean; noAiRef: boolean; deletedRef: boolean;
  rank?: number; tenant: string; thread: string; owner: string; visibility: string; archived: boolean; wake: boolean; threadNoAi: boolean; threadDeleted: boolean; trigger: string | null }
function message(index: number, patch: Partial<Message> = {}): Message {
  return { id: `70000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    at: '2026-11-03T13:54:12.123456Z', content: `Plain message ${index}`, role: 'assistant', semantic: 'plain',
    deleted: false, superseded: false, ai: true, noAiRef: false, deletedRef: false, tenant: tenantId,
    thread: threadId, owner: userId, visibility: 'private', archived: false, wake: true, threadNoAi: false, threadDeleted: false, trigger: null, ...patch }
}
const mixed = () => [message(1), message(2, { content: 'Vier Berichte, DIESELBE Krankheit', trigger: 'heartbeat' }),
  message(3), message(4, { semantic: 'error_notice' }), message(5, { semantic: 'understanding' }),
  message(6, { deleted: true }), message(7, { ai: false }), message(8, { superseded: true }),
  message(9, { noAiRef: true }), message(10, { deletedRef: true }), message(11, { role: 'user' }),
  message(12, { thread: '63000000-0000-4000-8000-000000000002', wake: false }),
  message(13, { tenant: '82000000-0000-4000-8000-000000000001' })]

/** A mixed-row stand-in plus independent compiled-SQL assertions: forbidden rows are never prefiltered fixtures. */
function fixture(options: { rows?: Message[]; missing?: boolean; denied?: boolean; actor?: string; session?: string; naturalMatches?: string[] } = {}) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver(), rows = options.rows ?? mixed()
  const actor = options.actor ?? userId, session = options.session ?? sessionId
  const parameter = (query: CompiledQuery, pattern: RegExp) => {
    const match = query.sql.match(pattern)
    expect(match, `bound predicate ${pattern}`).not.toBeNull()
    return query.parameters[Number(match![1]) - 1]
  }
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    expect(query.sql).toMatch(/^\s*(SELECT|WITH)/i)
    if (query.sql.includes('from "user_settings"')) {
      expect(query.parameters).toContain(tenantId)
      if (!query.sql.includes("value->>'thread_id'")) {
        expect(query.sql).toContain('"user_id" =')
        return { rows: options.missing || !query.parameters.includes(actor) ? [] : [{ value: { ...settings, session_id: session } }] }
      }
      return { rows: [{ user_id: actor, value: { ...settings, session_id: session } }] }
    }
    if (query.sql.includes('from "agent_session" as "session"')) {
      for (const predicate of ['"thread"."owner_user_id" =', '"thread"."visibility" =', '"thread"."is_archived" =']) expect(query.sql).toContain(predicate)
      expect(query.parameters).toContain(actor)
      expect(query.parameters).toContain('private')
      expect(query.parameters).toContain(false)
      return { rows: [{ id: session, agent_loop_version: 'current' }] }
    }
    if (query.sql.includes('from "object_ref"')) return { rows: options.denied ? [{ id: 'denied' }] : [] }
    if (!query.sql.includes('messages AS NOT MATERIALIZED')) throw new Error(`Unexpected read: ${query.sql}`)
    for (const predicate of ["m.role='assistant'", "m.semantic_type='plain'", 'm.deleted_at IS NULL',
      'm.superseded_by_message_id IS NULL', 'm.ai_context_enabled=true', 'length(m.content)>0',
      "t.visibility='private'", 'WITH wake_threads AS MATERIALIZED', 't.id IN (SELECT thread_id FROM wake_threads)',
      "wake_message.chat_turn_id=(wake.event_payload->>'chat_turn_id')::uuid",
      "wake_message.role='assistant'", "wake_message.semantic_type IS DISTINCT FROM 'understanding'",
      "wake.event_type='proactive.wakeup'", 'withheld.tenant_id=t.tenant_id',
      "withheld.object_type='chat_message' AND withheld.object_id=m.id",
      "withheld.object_type='chat_thread' AND withheld.object_id=t.id",
      '(withheld.deleted_at IS NOT NULL OR withheld.no_ai_usage)',
      "AT TIME ZONE 'UTC'", "HH24:MI:SS.US", 'numnode(',
      'created_at DESC,id DESC']) expect(query.sql).toContain(predicate)
    expect(parameter(query, /t\.tenant_id=\$(\d+)::uuid/)).toBe(tenantId)
    expect(parameter(query, /wake\.tenant_id=\$(\d+)::uuid/)).toBe(tenantId)
    expect(query.sql).not.toContain('wake_message.thread_id=t.id')
    expect(query.sql).not.toContain('wake_message.chat_turn_id::text')
    expect(query.sql.match(/JOIN public\.chat_messages wake_message/g)).toHaveLength(1)
    expect(query.sql).not.toContain('NOT t.is_archived')
    expect(query.sql).not.toMatch(/t\.id=\$\d+::uuid/)
    expect(parameter(query, /t\.owner_user_id=\$(\d+)::uuid/)).toBe(actor)
    expect(query.sql).not.toContain('wake.session_id=')
    let eligible = rows.filter(row => row.tenant === tenantId && row.owner === actor && row.visibility === 'private' &&
      !row.threadNoAi && !row.threadDeleted && rows.some(candidate => candidate.thread === row.thread && candidate.tenant === row.tenant && candidate.wake) && row.role === 'assistant' &&
      row.semantic === 'plain' && !row.deleted && !row.superseded && row.ai && !row.noAiRef && !row.deletedRef && row.content.length > 0)
    const from = query.sql.match(/m\.created_at >= \$(\d+)::timestamptz/)
    const to = query.sql.match(/m\.created_at < \$(\d+)::timestamptz/)
    if (from) eligible = eligible.filter(row => row.at >= String(query.parameters[Number(from[1]) - 1]))
    if (to) eligible = eligible.filter(row => row.at < String(query.parameters[Number(to[1]) - 1]))
    const words = [...query.sql.matchAll(/strpos\(lower\(m\.content\),lower\(\$(\d+)\)\)>0/g)]
      .map(match => String(query.parameters[Number(match[1]) - 1]).toLocaleLowerCase())
    const matched = options.naturalMatches && query.sql.includes("string_agg(quote_literal(stem)") ? eligible.filter(row => options.naturalMatches!.includes(row.id))
      : eligible.filter(row => words.every(word => row.content.toLocaleLowerCase().includes(word)))
    const fallback = words.length > 0 && matched.length === 0
    if (!fallback) eligible = matched
    const ranked = query.sql.includes('ORDER BY rank DESC,')
    eligible.sort((a, b) => (ranked ? (b.rank ?? 0) - (a.rank ?? 0) : 0) || b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    const total = eligible.length, boundary = query.sql.match(/\(created_at,id\)<\(\$(\d+)::timestamptz,\$(\d+)::uuid\)/)
    if (boundary) {
      const at = String(query.parameters[Number(boundary[1]) - 1]), id = String(query.parameters[Number(boundary[2]) - 1])
      eligible = eligible.filter(row => row.at < at || row.at === at && row.id < id)
    }
    const rankedBoundary = query.sql.match(/\(rank,created_at,id\)<\(\$(\d+)::real,\$(\d+)::timestamptz,\$(\d+)::uuid\)/)
    if (rankedBoundary) {
      const rank = Number(query.parameters[Number(rankedBoundary[1]) - 1]), at = String(query.parameters[Number(rankedBoundary[2]) - 1]), id = String(query.parameters[Number(rankedBoundary[3]) - 1])
      eligible = eligible.filter(row => (row.rank ?? 0) < rank || row.rank === rank && (row.at < at || row.at === at && row.id < id))
    }
    const take = Number(parameter(query, /LIMIT \$(\d+)\s*\)/))
    return { rows: [{ total_count: total, search_fallback: fallback, entries: eligible.slice(0, take).map(row => ({ id: row.id, thread_id: row.thread, at: row.at,
      content: row.content, excerpt_content: row.content, rank: row.rank ?? 0, revision: '17', hit_at: words.length && !fallback ? Array.from(row.content.slice(0, row.content.toLocaleLowerCase().indexOf(words[0]!))).length + 1 : 0,
      trigger: row.trigger })) }] }
  }, streamQuery: async function* () { throw new Error('unused') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, rows }
}

describe('own background written messages', () => {
  it('serves only readable assistant/plain messages, newest-first with stable microsecond pagination and no writes', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const { db, queries, rows } = fixture()
    const originalRows = JSON.stringify(rows)
    const first = await readBackgroundMessages(db, scope)
    expect(first.records.map(row => row.ref)).toEqual([`chat_message:${message(3).id}`, `chat_message:${message(2).id}`])
    expect(first).toMatchObject({ total_count: 3, has_more: true })
    expect(first.records[1]).toMatchObject({ at: '2026-11-03T13:54:12.123456Z', text: 'Vier Berichte, DIESELBE Krankheit',
      text_truncated: false, trigger: 'heartbeat', href: `/chat?conversation=${threadId}&message=${message(2).id}` })
    expect(first.records[0]).not.toHaveProperty('trigger')
    const second = await readBackgroundMessages(db, { ...scope, cursor: first.continuation.token! })
    expect(second.records.map(row => row.ref)).toEqual([`chat_message:${message(1).id}`])
    expect(second).toMatchObject({ total_count: 3, has_more: false, continuation: { supported: true, token: null } })
    expect(new Set([...first.records, ...second.records].map(row => row.ref)).size).toBe(3)
    for (const page of [first, second]) {
      expect(page.limitations.join(' ')).toContain('selected messages newest first')
      expect(page.limitations.join(' ')).toContain('timestamp in Europe/Vienna')
      expect(page.limitations.join(' ')).toContain('returned relative href unchanged')
      expect(page.limitations.join(' ')).toContain('date_range and question unchanged')
    }
    expect(JSON.stringify(rows)).toBe(originalRows)
    expect(queries.every(query => /^\s*(SELECT|WITH)/i.test(query.sql))).toBe(true)
    expect(queries.some(query => /INSERT|UPDATE|DELETE\s+FROM/i.test(query.sql))).toBe(false)
  })

  it.each([
    ['2026-11-03T13:54:12.123456Z', '03.11.2026, 14:54'],
    ['2026-07-03T13:54:12.123456Z', '03.07.2026, 15:54'],
    ['2026-11-03T23:54:12.123456Z', '04.11.2026, 00:54'],
  ])('pairs the exact source link with Vienna time in a copy-ready citation (%s)', async (at, localTime) => {
    const row = message(20, { at, content: 'Synthetic background text; no private health content.' })
    const { db } = fixture({ rows: [row] })
    try {
      const request = { domain: 'my_background_work', read_mode: 'messages', answer_contract: 'research' }
      const output = await new BackgroundWorkReadAdapter(db).read({ ...scope,
        domain: 'my_background_work', readMode: 'messages', answerContract: 'research' })
      const href = `/chat?conversation=${threadId}&message=${row.id}`
      const citation = `[Meine Hintergrundnachricht vom ${localTime} (Wien)](${href})`
      expect(output.records[0]).toMatchObject({ ref: `chat_message:${row.id}`, at, href,
        citation, text: row.content, text_truncated: false })
      // Exercise the real MAIN transport too, rather than only the stored broker row.
      const wire = JSON.parse(chatToolModelView('workspace_read', request, JSON.stringify(output)))
      expect(wire.records[0]).toMatchObject({ at, href, citation, text: row.content })
    } finally { await db.destroy() }
  })

  it('delivers the background citation method in the native workspace-read schema', () => {
    const native = fixedChatToolSchemas().find(tool => tool.name === 'workspace_read')!
    const wire = JSON.stringify(native.inputSchema)
    expect(wire).toContain('returned citation Markdown unchanged')
    expect(wire).toContain('final answer content')
    expect(wire).toContain('real relative source URL')
  })

  it('compiles parameterized German search and preserves literal fallback without wildcard or SQL injection expansion', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const { db, queries } = fixture({ rows: [...mixed(), message(14, { content: 'Dieselbe andere Notiz' }),
      message(15, { content: 'Andere Krankheit' }), message(16, { content: 'Literal %_\\ token' })] })
    const match = await readBackgroundMessages(db, { ...scope, question: 'dieselbe Krankheit' })
    expect(match.records.map(row => row.ref)).toEqual([`chat_message:${message(2).id}`])
    expect(queries.at(-1)!.sql).toContain("to_tsvector('german', m.content) @@ websearch_to_tsquery('german',")
    expect(queries.at(-1)!.parameters).toContain('dieselbe Krankheit')
    expect(queries.at(-1)!.parameters).toContain('dieselbe')
    expect(queries.at(-1)!.parameters).toContain('Krankheit')
    const wildcard = await readBackgroundMessages(db, { ...scope, question: '%_\\' })
    expect(wildcard.records.map(row => row.ref)).toEqual([`chat_message:${message(16).id}`])
    const injection = await readBackgroundMessages(db, { ...scope, question: "' OR TRUE --" })
    expect(injection.records).toHaveLength(2)
    expect(injection.limitations.join(' ')).toContain('Keine wörtlichen Treffer.')
    expect(queries.at(-1)!.sql).not.toContain("' OR TRUE")
  })

  it('pages newest fallback excerpts within the requested date range and labels them without negative claims', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const { db } = fixture({ rows: [message(1), message(2), message(3),
      message(4, { at: '2026-11-02T00:00:00.000000Z' })] })
    const input = { ...scope, question: 'Unauffindbar', dateRange: { from: '2026-11-03T00:00:00Z' } }
    const adapter = new BackgroundWorkReadAdapter(db)
    const first = await adapter.read({ ...input, domain: 'my_background_work', readMode: 'messages', answerContract: 'list' })
    expect(first.records.map(row => row.ref)).toEqual([`chat_message:${message(3).id}`, `chat_message:${message(2).id}`])
    expect(first.meta.coverage.total_count).toBe(3)
    expect(first.meta.limitations.join(' ')).toContain('Keine wörtlichen Treffer.')
    const second = await adapter.read({ ...input, domain: 'my_background_work', readMode: 'messages', answerContract: 'list', cursor: first.meta.continuation.token! })
    expect(second.records.map(row => row.ref)).toEqual([`chat_message:${message(1).id}`])
    expect(second.meta.limitations.join(' ')).toContain('Keine wörtlichen Treffer.')
    expect(second.meta.coverage.negative_claims_allowed).toBe(false)
  })

  it('centers a Unicode-safe excerpt on a hit far beyond the opening 300 characters', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const content = '😀'.repeat(1000) + 'Krankheit' + 'ä'.repeat(500)
    const { db } = fixture({ rows: [message(1, { content })] })
    const page = await readBackgroundMessages(db, { ...scope, question: 'Krankheit' })
    expect(Array.from(page.records[0]!.text)).toHaveLength(300)
    expect(page.records[0]!.text).toContain('Krankheit')
    expect(page.records[0]!.text_truncated).toBe(true)
    const detail = page.records[0]!.source_detail!
    expect(detail).toMatchObject({ domain: 'chat', read_mode: 'transcript', record_ref: `chat_thread:${threadId}` })
    expect(decodeChatTranscriptContinuation(detail.continuation_token,
      { tenantId, actorId: userId, threadId, revision: '17' })).toMatchObject({
      threadId, message: { messageId: message(1).id, offset: 0 } })
  })

  it('ranks natural-question OR matches and continues across unequal ranks and timestamp ties without gaps', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const rows = [message(1, { content: 'Krankheit', rank: 0.8, at: '2026-11-02T00:00:00.000000Z' }),
      message(2, { content: 'notiert', rank: 0.2 }), message(3, { content: 'notiert', rank: 0.2 })]
    const { db, queries } = fixture({ rows, naturalMatches: rows.map(row => row.id) })
    const question = 'Was habe ich zu Krankheiten notiert?'
    const received: string[] = []
    let cursor: string | undefined
    do {
      const page = await readBackgroundMessages(db, { ...scope, count: 1, question, cursor })
      received.push(...page.records.map(row => row.ref))
      expect(page.limitations.join(' ')).toContain('preserve their relevance order')
      cursor = page.continuation.token ?? undefined
    } while (cursor)
    expect(received).toEqual([1, 3, 2].map(index => `chat_message:${message(index).id}`))
    const query = queries.find(query => query.sql.includes('messages AS NOT MATERIALIZED'))!
    expect(query.sql).toContain("string_agg(quote_literal(stem), ' | ')")
    expect(query.sql).toContain("tsvector_to_array(to_tsvector('german',")
    expect(query.sql).toContain('ts_rank_cd(')
    expect(query.sql).not.toContain('websearch_to_tsquery')
    const malformed = encodeReadCursor({ scope: { tenantId, actorId: userId }, adapter: 'my_background_work',
      shape: 'my_background_work.messages', binding: readCursorBinding({ session: sessionId, date_range: null, question }),
      position: { at: rows[0]!.at, id: rows[0]!.id } })
    await expect(readBackgroundMessages(db, { ...scope, question, cursor: malformed })).rejects.toThrow()
  })

  it('reads rotated private wakeup threads with row-bound sources and chronological date paging despite unequal ranks', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const historical = message(21, { thread: archivedThreadId, archived: true, at: '2026-11-03T13:54:12.000000Z',
      content: 'Der outside-the-box-Fund des Tages: dieselbe Krankheit ' + 'background '.repeat(50), rank: 0.9, trigger: 'heartbeat' })
    const current = message(22, { at: '2026-11-03T14:00:00.000000Z', content: 'Krankheit notiert', rank: 0.1 })
    const rows = [historical, current,
      message(23, { thread: '63000000-0000-4000-8000-000000000004', owner: otherUser, archived: true }),
      message(24, { thread: '63000000-0000-4000-8000-000000000005', wake: false }),
      message(25, { thread: '63000000-0000-4000-8000-000000000006', visibility: 'shared' }),
      message(26, { thread: '63000000-0000-4000-8000-000000000007', archived: true, threadNoAi: true }),
      message(27, { thread: '63000000-0000-4000-8000-000000000008', archived: true, threadDeleted: true })]
    const { db, queries } = fixture({ rows, naturalMatches: rows.map(row => row.id) })
    const input = { ...scope, question: 'Was hast du heute zu Krankheiten notiert?',
      dateRange: { from: '2026-11-03T00:00:00Z', to: '2026-11-04T00:00:00Z' } }
    const all = await readBackgroundMessages(db, input)
    expect(all.records.map(row => row.ref)).toEqual([current, historical].map(row => `chat_message:${row.id}`))
    expect(all.source_refs).toEqual([`chat_thread:${threadId}`, `chat_thread:${archivedThreadId}`,
      `chat_message:${current.id}`, `chat_message:${historical.id}`])
    const first = await readBackgroundMessages(db, { ...input, count: 1 })
    const second = await readBackgroundMessages(db, { ...input, count: 1, cursor: first.continuation.token! })
    expect(second.records.map(row => row.ref)).toEqual([`chat_message:${historical.id}`])
    expect(second.has_more).toBe(false)
    expect(second.records[0]).toMatchObject({ trigger: 'heartbeat',
      href: `/chat?conversation=${archivedThreadId}&message=${historical.id}`,
      source_detail: { record_ref: `chat_thread:${archivedThreadId}` } })
    expect(decodeChatTranscriptContinuation(second.records[0]!.source_detail!.continuation_token,
      { tenantId, actorId: userId, threadId: archivedThreadId, revision: '17' })).toMatchObject({
      threadId: archivedThreadId, message: { messageId: historical.id, offset: 0 } })
    expect(second.limitations.join(' ')).toContain('selected messages newest first')
    expect(second.limitations.join(' ')).not.toContain('relevance order')
    const query = queries.at(-1)!
    expect(query.sql).toContain('(created_at,id)<(')
    expect(query.sql).not.toContain('(rank,created_at,id)<(')
    expect(query.sql).not.toContain('ORDER BY rank DESC,')
    const quote = await readBackgroundMessages(db, { ...scope, question: 'dieselbe Krankheit' })
    expect(quote.records.map(row => row.ref)).toEqual([`chat_message:${historical.id}`])
    const foreign = fixture({ rows: [current, historical], actor: otherUser })
    expect((await readBackgroundMessages(foreign.db, { ...scope, userId: otherUser, question: 'dieselbe Krankheit' })).records).toEqual([])
  })

  it('uses the actions date-range boundaries and counts only matching messages', async () => {
    const { db } = fixture({ rows: [message(1), message(2, { at: '2026-11-04T00:00:00.000000Z' }),
      message(3, { at: '2026-11-02T00:00:00.000000Z' })] })
    const result = await readBackgroundMessages(db, { ...scope, dateRange: {
      from: '2026-11-03T00:00:00.000000Z', to: '2026-11-04T00:00:00.000000Z' } })
    expect(result.total_count).toBe(1)
    expect(result.records[0]!.ref).toBe(`chat_message:${message(1).id}`)
  })

  it('returns no history for a user without an own binding and denies an excluded B thread before reading messages', async () => {
    const missing = fixture({ missing: true })
    expect((await readBackgroundMessages(missing.db, { ...scope, userId: otherUser })).records).toEqual([])
    expect(missing.queries).toHaveLength(1)
    const denied = fixture({ denied: true })
    await expect(readBackgroundMessages(denied.db, scope)).rejects.toThrow('not readable')
    expect(denied.queries.some(query => query.sql.includes('messages AS NOT MATERIALIZED'))).toBe(false)
  })

  it('binds continuation to question, tenant, user, session, date range and the messages shape', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const base = fixture()
    const first = await readBackgroundMessages(base.db, { ...scope, count: 1 })
    const cursor = first.continuation.token!
    for (const patch of [{ question: 'changed' }, { dateRange: { from: '2026-11-03T00:00:00Z' } }]) {
      await expect(readBackgroundMessages(base.db, { ...scope, ...patch, cursor })).rejects.toThrow()
    }
    const foreign = fixture({ actor: otherUser })
    await expect(readBackgroundMessages(foreign.db, { ...scope, userId: otherUser, cursor })).rejects.toThrow()
    const changedSession = fixture({ session: '62000000-0000-4000-8000-000000000002' })
    await expect(readBackgroundMessages(changedSession.db, { ...scope, cursor })).rejects.toThrow()
    // Different tenant is rejected by the signed envelope itself, independently of a DB fixture.
    const forgedTenant = encodeReadCursor({ scope: { tenantId: '82000000-0000-4000-8000-000000000001', actorId: userId },
      adapter: 'my_background_work', shape: 'my_background_work.messages',
      binding: readCursorBinding({ session: sessionId, date_range: null, question: null }),
      position: { at: message(2).at, id: message(2).id } })
    await expect(readBackgroundMessages(base.db, { ...scope, cursor: forgedTenant })).rejects.toThrow()
    const actionsCursor = encodeReadCursor({ scope: { tenantId, actorId: userId }, adapter: 'my_background_work',
      shape: 'my_background_work.actions', binding: readCursorBinding({ session: sessionId, date_range: null }),
      position: { at: message(2).at, id: message(2).id } })
    await expect(readBackgroundMessages(base.db, { ...scope, cursor: actionsCursor })).rejects.toThrow()
  })

  it('labels Unicode-safe text truncation and exposes message authority and source refs without a completeness claim', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const { db } = fixture({ rows: [message(1, { content: '😀'.repeat(4001) })] })
    const result = await new BackgroundWorkReadAdapter(db).read({ ...scope, domain: 'my_background_work',
      readMode: 'messages', answerContract: 'list' })
    expect(Array.from(String(result.records[0]!.text))).toHaveLength(300)
    expect(result.records[0]!.text_truncated).toBe(true)
    expect(result.meta.authority.source_of_truth).toBe('chat_messages')
    expect(result.meta.source_refs).toEqual([`chat_thread:${threadId}`, `chat_message:${message(1).id}`])
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('300')
  })

  it('fits whole-message byte pages and recovers every long UTF-8/escaped record through the existing keyset', async () => {
    process.env.JWT_SECRET = 'synthetic-background-messages-test-key-32'
    const rows = Array.from({ length: 55 }, (_, index) => message(index + 1, {
      content: index % 3 === 0 ? '😀'.repeat(4000) : index % 3 === 1
        ? '"\\\n\t\u0000'.repeat(800) : `Message ${index}: ` + 'Ä\"\\\n'.repeat(1000),
      trigger: 'heartbeat',
    }))
    // The original count-only first page already exceeds the tool cap before its metadata.
    expect(Buffer.byteLength(JSON.stringify(rows.slice(0, 25).map(row => row.content)), 'utf8'))
      .toBeGreaterThan(metadataMap.workspace_read.max_result_bytes)
    const { db, queries } = fixture({ rows }), adapter = new BackgroundWorkReadAdapter(db)
    const received: Array<Record<string, unknown>> = [], tokens = new Set<string>(), sizes: number[] = []
    let cursor: string | undefined
    do {
      const result = await adapter.read({ ...scope, count: 25, domain: 'my_background_work',
        readMode: 'messages', answerContract: 'list', ...(cursor ? { cursor } : {}) })
      expect(result.records.length).toBeGreaterThan(0)
      expect(result.records.length).toBeLessThanOrEqual(25)
      expect(result.meta.coverage.total_count).toBe(55)
      expect(result.meta.coverage.returned_count).toBe(result.records.length)
      expect(result.meta.authority.source_of_truth).toBe('chat_messages')
      expect(result.meta.source_refs).toEqual([`chat_thread:${threadId}`, ...result.records.map(row => row.ref)])
      const warnings = result.meta.limitations.map(message => ({ code: 'READ_ADAPTER_LIMITATION', message }))
      if (result.meta.coverage.has_more) warnings.unshift({ code: 'RESULT_COUNT_INCOMPLETE',
        message: `Returned ${result.records.length} workspace records; additional matching records exist.` })
      const serialized = JSON.stringify({ result: { records: result.records, read_adapter_meta: result.meta,
        warnings, provenance: { source_refs: result.meta.source_refs } } }, null, 2)
      const bytes = Buffer.byteLength(serialized, 'utf8'), escapedBytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8')
      sizes.push(Math.max(bytes, escapedBytes))
      expect(bytes + 4096).toBeLessThanOrEqual(metadataMap.workspace_read.max_result_bytes)
      expect(escapedBytes + 4096).toBeLessThanOrEqual(metadataMap.workspace_read.max_result_bytes)
      received.push(...result.records)
      cursor = result.meta.continuation.token ?? undefined
      if (result.meta.coverage.has_more) {
        expect(result.meta.coverage.negative_claims_allowed).toBe(false)
        expect(cursor).toBeTypeOf('string')
        expect(tokens.has(cursor!)).toBe(false)
        tokens.add(cursor!)
        expect(result.meta.limitations.join(' ')).toContain('continuation_token')
      } else expect(cursor).toBeUndefined()
    } while (cursor)
    expect(tokens.size).toBeGreaterThan(0)
    const expected = [...rows].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    expect(received.map(row => row.ref)).toEqual(expected.map(row => `chat_message:${row.id}`))
    expect(new Set(received.map(row => row.ref)).size).toBe(55)
    for (const [index, row] of received.entries()) {
      const source = expected[index]!
      expect(row.text).toBe(Array.from(source.content).slice(0, 300).join(''))
      expect(row.text_truncated).toBe(Array.from(source.content).length > 300)
      expect(row.href).toBe(`/chat?conversation=${threadId}&message=${source.id}`)
      expect(row.trigger).toBe('heartbeat')
      expect(row.at).toBe(source.at)
    }
    expect(queries.filter(query => query.sql.includes('messages AS NOT MATERIALIZED')).every(query => query.parameters.includes(26))).toBe(true)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(metadataMap.workspace_read.max_result_bytes - 4096)
  })

  it.each(['status', 'stops', 'responsibility'] as const)('still refuses paging and dates for %s', async readMode => {
    const { db, queries } = fixture()
    const adapter = new BackgroundWorkReadAdapter(db)
    for (const patch of [{ cursor: 'invalid' }, { dateRange: { from: '2026-11-03T00:00:00Z' } }]) {
      await expect(adapter.read({ ...scope, domain: 'my_background_work', readMode, answerContract: 'list', ...patch })).rejects.toThrow('apply only')
    }
    expect(queries).toHaveLength(0)
  })
})
