import { afterAll, describe, expect, it } from 'vitest'
import { sql, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { BackgroundWorkReadAdapter, readBackgroundMessages } from './BackgroundWorkReadAdapter'
import { PROACTIVE_KEY } from '../ProactivePolicy'

/** Real German parser, index and privacy predicates; the unit fixture deliberately does not fake stemming. */
describe('background messages German full-text search on Schema V1', () => {
  const db = createTestDb()
  afterAll(() => db.destroy())

  it('finds stems and quotations, pages disclosed fallback excerpts, stays private and uses the GIN index on 10,000 rows', async () => {
    const rollback = new Error('ROLLBACK_SYNTHETIC_917')
    const originalJwt = process.env.JWT_SECRET
    process.env.JWT_SECRET = 'synthetic-background-messages-integration-32'
    try {
      await db.transaction().execute(async trx => {
        await sql`SELECT set_config('app.is_platform_admin','true',true)`.execute(trx)
        const tenantId = id(), foreignTenant = id(), threadId = id(), agentId = id(), sessionId = id()
        await ensureTenant(trx, tenantId)
        await ensureTenant(trx, foreignTenant)
        const users = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 2`.execute(trx)
        expect(users.rows).toHaveLength(2)
        const userId = users.rows[0]!.id, otherUser = users.rows[1]!.id
        await sql`INSERT INTO agent (id,tenant_id,name,display_name,agent_key,role)
          VALUES (${agentId},${tenantId},'TEST 9.17','TEST 9.17',${`test-${agentId}`},'communicator')`.execute(trx)
        await sql`INSERT INTO chat_threads (id,tenant_id,owner_user_id,assigned_agent_id,visibility,title)
          VALUES (${threadId},${tenantId},${userId},${agentId},'private','TEST 9.17')`.execute(trx)
        await sql`INSERT INTO agent_session (id,tenant_id,agent_id,session_type,source_entity_type,source_entity_id)
          VALUES (${sessionId},${tenantId},${agentId},'chat','chat_thread',${threadId})`.execute(trx)
        const settings = { enabled: false, thread_id: threadId, session_id: sessionId, agent_id: agentId }
        await sql`INSERT INTO user_settings (tenant_id,user_id,key,value)
          VALUES (${tenantId},${userId},${PROACTIVE_KEY},${JSON.stringify(settings)}::jsonb)`.execute(trx)
        const diseaseId = id(), quoteId = id(), forbiddenId = id()
        await sql`INSERT INTO chat_messages (id,thread_id,role,content,semantic_type,created_at) VALUES
          (${diseaseId},${threadId},'assistant',${'😀 '.repeat(600) + 'Ich habe zu Krankheit notiert: Vorsicht bei der Planung. ' + 'Ende '.repeat(100)},'plain','2026-11-03T14:00:00Z'),
          (${quoteId},${threadId},'assistant','Der outside-the-box-Fund des Tages: dieselbe Krankheit','plain','2026-11-03T13:54:12Z'),
          (${forbiddenId},${threadId},'assistant','Krankheiten notieren verboten','plain','2026-11-03T15:00:00Z')`.execute(trx)
        await sql`UPDATE chat_messages SET ai_context_enabled=false WHERE id=${forbiddenId}`.execute(trx)
        await sql`INSERT INTO chat_messages (thread_id,role,content,semantic_type,created_at)
          SELECT ${threadId},'assistant','TEST Rauschen ' || n || repeat(' Hintergrundtext',30),'plain',
            '2026-11-02T00:00:00Z'::timestamptz + n * interval '1 microsecond'
          FROM generate_series(1,9997) n`.execute(trx)
        const index = await sql<{ indexdef: string }>`SELECT indexdef FROM pg_indexes
          WHERE schemaname='public' AND indexname='chat_messages_assistant_plain_german_search_idx'`.execute(trx)
        expect(index.rows[0]?.indexdef).toContain('USING gin')
        await sql`ANALYZE chat_messages`.execute(trx)
        const statements: CompiledQuery[] = []
        const reader = trx.withPlugin({
          transformQuery(args) {
            const query = new PostgresQueryCompiler().compileQuery(args.node, args.queryId)
            if (query.sql.includes('WITH messages AS')) statements.push(query)
            return args.node
          },
          async transformResult(args) { return args.result },
        })
        const scope = { tenantId, userId, count: 1 }
        const before = await sql`SELECT (SELECT count(*) FROM agent_session_pending_event WHERE session_id=${sessionId}) wakes,
          (SELECT count(*) FROM agent_session_step WHERE session_id=${sessionId}) steps`.execute(trx)
        for (let repeat = 0; repeat < 3; repeat++) {
          const stems = await readBackgroundMessages(reader, { ...scope, question: 'Was habe ich zu Krankheiten notiert?' })
          expect(stems.records.map(row => row.ref)).toEqual([`chat_message:${diseaseId}`])
          expect(stems.limitations.join(' ')).not.toContain('Keine wörtlichen Treffer.')
          expect(Array.from(stems.records[0]!.text)).toHaveLength(300)
          expect(stems.records[0]!.text).toContain('Krankheit')
          expect(stems.total_count).toBe(2)
          const rankedNext = await readBackgroundMessages(reader, { ...scope, question: 'Was habe ich zu Krankheiten notiert?', cursor: stems.continuation.token! })
          expect(rankedNext.records.map(row => row.ref)).toEqual([`chat_message:${quoteId}`])
          expect(rankedNext.has_more).toBe(false)
          const quote = await readBackgroundMessages(reader, { ...scope, question: 'Der outside-the-box-Fund des Tages dieselbe Krankheit' })
          expect(quote.records[0]?.ref).toBe(`chat_message:${quoteId}`)
        }
        // German removes “dieselbe”; quote the identifying words as in card T2. For a
        // stopword-only query keep the old substring predicate (“und” also occurs in “Fund”).
        const stopword = await readBackgroundMessages(reader, { ...scope, question: 'und' })
        expect(stopword.records.map(row => row.ref)).toEqual([`chat_message:${quoteId}`])
        expect(stopword.limitations.join(' ')).not.toContain('Keine wörtlichen Treffer.')
        const range = { from: '2026-11-03T00:00:00Z', to: '2026-11-04T00:00:00Z' }
        for (const question of [undefined, 'oder', 'UnauffindbarerSuchbegriff']) {
          const first = await readBackgroundMessages(reader, { ...scope, question, dateRange: range })
          expect(first.total_count).toBe(2)
          expect(first.records[0]?.ref).toBe(`chat_message:${diseaseId}`)
          if (question) expect(first.limitations.join(' ')).toContain('Keine wörtlichen Treffer.')
          const next = await readBackgroundMessages(reader, { ...scope, question, dateRange: range, cursor: first.continuation.token! })
          expect(next.records.map(row => row.ref)).toEqual([`chat_message:${quoteId}`])
          expect(next.has_more).toBe(false)
        }
        const fallback = await new BackgroundWorkReadAdapter(trx).read({ ...scope, count: 10, domain: 'my_background_work',
          readMode: 'messages', question: 'UnauffindbarerSuchbegriff', dateRange: range, answerContract: 'list' })
        expect(fallback.meta.coverage.negative_claims_allowed).toBe(false)
        for (const identity of [{ tenantId, userId: otherUser }, { tenantId: foreignTenant, userId }]) {
          expect((await readBackgroundMessages(reader, { ...scope, ...identity, question: 'Krankheit' })).records).toEqual([])
        }
        const after = await sql`SELECT (SELECT count(*) FROM agent_session_pending_event WHERE session_id=${sessionId}) wakes,
          (SELECT count(*) FROM agent_session_step WHERE session_id=${sessionId}) steps`.execute(trx)
        expect(after.rows).toEqual(before.rows)
        const explain = await sql<{ 'QUERY PLAN': any }>`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id FROM chat_messages WHERE role='assistant' AND semantic_type='plain'
            AND thread_id=${threadId} AND ai_context_enabled=true AND deleted_at IS NULL
            AND superseded_by_message_id IS NULL
            AND to_tsvector('german', content) @@ websearch_to_tsquery('german','Krankheiten notiert')
          ORDER BY created_at DESC,id DESC LIMIT 100`.execute(trx)
        const plan = explain.rows[0]!['QUERY PLAN'][0]
        console.log('9.17 EXPLAIN 10000 synthetic messages:', JSON.stringify(plan))
        expect(JSON.stringify(plan)).toContain('chat_messages_assistant_plain_german_search_idx')
        expect(plan['Execution Time']).toBeLessThanOrEqual(100)
        const actualQuery = statements[0]!
        const actualExplain = await trx.executeQuery<{ 'QUERY PLAN': any }>({ ...actualQuery,
          sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${actualQuery.sql}` })
        const actualPlan = actualExplain.rows[0]!['QUERY PLAN'][0]
        console.log('9.17 actual ranked adapter EXPLAIN 10000 synthetic messages:', JSON.stringify(actualPlan))
        expect(JSON.stringify(actualPlan)).toContain('chat_messages_assistant_plain_german_search_idx')
        expect(actualPlan['Execution Time']).toBeLessThanOrEqual(100)
        throw rollback
      })
    } catch (error) {
      if (error !== rollback) throw error
    } finally { process.env.JWT_SECRET = originalJwt }
  })
})
