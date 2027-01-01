// Function words of a question against the real text search dictionaries.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { createDbStatementCounterScope } from '../../config/db-statement-counter'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { runWithChatTurnSnapshot } from '../chat/ChatTurnSnapshot'
import { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import * as previousEvidence from '../../ai-employees/canonical/start/previousEvidence'
import { ChatReadAdapter } from '../read-adapters/ChatReadAdapter'
import { deliveredMailKey } from '../read-adapters/EmailReadCursor'
import { withChatReadPages } from './ChatReadPages'
import { ChatReadGatewayService } from './ChatReadGatewayService'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const owner = randomUUID()
const threads = { subject: randomUUID(), words: randomUUID() }
const search = (question: string, topicTerms?: string[]) =>
  runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole: 'user', isPlatformAdmin: false }, () =>
    new ChatReadGatewayService(getDatabase()).topicSearch({ tenantId, ownerUserId: owner, question, topicTerms }))
const found = (result: Awaited<ReturnType<typeof search>>) => result.threads.map(thread =>
  Object.entries(threads).find(([, id]) => thread.ref === 'chat_thread:' + id)?.[0]).sort()

describe.skipIf(!url)('function words in the chat word search', () => {
  beforeAll(async () => {
    vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('no provider in this test'))
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    await run(sql`SELECT set_config('app.tenant_id',${tenantId},false)`)
    await run(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${owner}::uuid,'authenticated','authenticated',${owner + '@test.example.com'},'x')`)
    await run(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${owner}::uuid,${owner}::uuid,${owner + '@test.example.com'},'Words',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    for (const [name, id] of Object.entries(threads)) {
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,${name},'private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${randomUUID()}::uuid,${id}::uuid,'user',
        ${name === 'subject' ? 'Zorana Quellenfeld nutzt Brevo' : 'Das ist mit dem Termin für heute und the other one'})`)
    }
  })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  it.each(['Was ist mit Zorana?', 'What is the plan with Brevo and the rest', 'Und für wen ist das Quellenfeld?'])(
    'finds only the subject for %s and says which words were left out', async question => {
      const result = await search(question)
      expect(found(result)).toEqual(['subject'])
      const said = result.limitations.filter(line => line.startsWith('Common function words'))
      expect(said).toHaveLength(1)
      // It names them, and none of them is the subject.
      expect(said[0]).toMatch(/were not used as search words: [^.]*\b(?:ist|mit|the|what|und|für)\b/)
      expect(said[0]).not.toMatch(/zorana|brevo|quellenfeld/)
    })

  it('still searches function words when the question holds nothing else', async () => {
    expect(found(await search('Was ist mit und für das?'))).toEqual(['words'])
  })

  it('keeps explicit topic terms literal and does not claim an omission', async () => {
    const result = await search('Was ist mit Zorana?', ['mit'])
    expect(found(result)).toEqual(['words'])
    expect(result.limitations.some(line => line.startsWith('Common function words'))).toBe(false)
  })

  it('invents no match for a subject nobody wrote about', async () => {
    expect(found(await search('Was ist mit Xaverl?'))).toEqual([])
  })

  it('leaves out the question being answered and marks earlier messages of the same conversation', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    const [agentId, threadId, earlier, asked, turnId] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string]
    await run(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name) VALUES (${agentId}::uuid,${tenantId}::uuid,'topic-words','communicator',${'topic-' + agentId},'SARA')`)
    await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${owner}::uuid,'running','private')`)
    await run(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES (${earlier}::uuid,${threadId}::uuid,'user','Tannenhof liefert Freitag','2026-03-01T10:00:00Z'),
      (${asked}::uuid,${threadId}::uuid,'user','Wann liefert Tannenhof? Tannenhof!','2026-03-01T11:00:00Z')`)
    await run(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,status)
      VALUES (${turnId}::uuid,${tenantId}::uuid,${threadId}::uuid,${asked}::uuid,${owner}::uuid,${agentId}::uuid,'running')`)
    const matched = (result: Awaited<ReturnType<typeof search>>) => result.threads.map(thread => [thread.matched_message_refs, thread.current_conversation])
    expect(matched(await runWithChatTurnSnapshot({ tenantId, threadId, turnId, sessionId: null }, () => search('Tannenhof'))))
      .toEqual([[['chat_message:' + earlier], true]])
    // Outside the turn both are ordinary messages.
    const [[refs, current]] = matched(await search('Tannenhof')) as [[string[], unknown]]
    expect([...refs].sort()).toEqual(['chat_message:' + earlier, 'chat_message:' + asked].sort())
    expect(current).toBeUndefined()
  })

  it('checks the page and every conversation with the word in one step, and names those behind the page', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    for (let n = 0; n < 14; n++) {
      const thread = randomUUID()
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,${'Answer ' + n},'private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (gen_random_uuid(),${thread}::uuid,'assistant',${'Birkenfeld Antwort ' + n})`)
    }
    const checked = vi.spyOn(previousEvidence, 'withheldHistoryAnswers')
    try {
      const context = { tenantId, userId: owner, tenantRole: 'user' as const, isPlatformAdmin: false }
      const page = await runWithDatabaseTenantContext(context, () => new ChatReadGatewayService(getDatabase()).topicSearch({ tenantId, ownerUserId: owner, question: 'Birkenfeld', count: 5 }))
      expect(page.threads.filter(thread => !thread.named_only)).toHaveLength(5)
      expect(page.threads.filter(thread => thread.named_only)).toHaveLength(9)
      expect(page.coverage).toMatchObject({ examined_count: 14, omitted_count: 0, has_more: false })
      expect(page.limitations[0]).toContain('Complete count: 14 of your conversations and 0 test conversations contain the word \u201CBirkenfeld\u201D')
      // A number of conversations names only readable ones, so all of them are checked, together.
      expect(checked.mock.calls.map(call => call[3].length)).toEqual([14])
    } finally { checked.mockRestore() }
  })

  it('fetches more answers only for the withheld ones, and says what the number of them means', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!), answers: { thread: string; message: string }[] = []
    const say = async (thread: string, role: string, content: string) => {
      const message = randomUUID()
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${message}::uuid,${thread}::uuid,${role},${content})`)
      return message
    }
    for (let n = 0; n < 40; n++) {
      const thread = randomUUID()
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,${'Moor ' + n},'private')`)
      answers.push({ thread, message: await say(thread, 'assistant', 'Moorhof Antwort ' + n) })
    }
    const context = { tenantId, userId: owner, tenantRole: 'user' as const, isPlatformAdmin: false }
    const measured = async (actor = owner) => {
      const checked = vi.spyOn(previousEvidence, 'withheldHistoryAnswers'), counter = createDbStatementCounterScope('search')
      try {
        const page = await counter.run(() => runWithDatabaseTenantContext({ ...context, userId: actor }, () =>
          new ChatReadGatewayService(getDatabase()).topicSearch({ tenantId, ownerUserId: actor, question: 'Moorhof', count: 5 })))
        return { page, asked: checked.mock.calls.map(call => call[3].length), statements: counter.wireQueries(), refs: page.threads.map(thread => thread.ref.slice(12)),
          notice: page.limitations.find(line => line.includes('could not be verified')) }
      } finally { checked.mockRestore() }
    }
    const open = await measured()
    expect(open).toMatchObject({ asked: [40], notice: undefined })
    // Every second conversation of that page rests on a source nothing proves any more, and has one weak match at the very end.
    const closed = open.refs.slice(0, 5).filter((_, index) => index % 2 === 0)
    for (const thread of closed) {
      await run(sql`UPDATE chat_messages SET sources=${JSON.stringify([{ tool: 'workspace_read', entity_type: 'task', entity_id: 'task:' + randomUUID() }])}::jsonb WHERE id=${answers.find(answer => answer.thread === thread)!.message}::uuid`)
      await say(thread, 'user', 'Moorhof ' + 'Beiwerk '.repeat(400))
    }
    // One more conversation holds the word only in such an answer. It is in no number and no line.
    const only = randomUUID()
    await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${only}::uuid,${tenantId}::uuid,${owner}::uuid,'Moor closed','private')`)
    // Long, so that it ranks behind the page and leaves the page as it was.
    const unproven = await say(only, 'assistant', 'Moorhof ' + 'Beiwerk '.repeat(400))
    await run(sql`UPDATE chat_messages SET sources=${JSON.stringify([{ tool: 'workspace_read', entity_type: 'task', entity_id: 'task:' + randomUUID() }])}::jsonb WHERE id=${unproven}::uuid`)
    const partly = await measured()
    expect(partly.refs).not.toContain(only)
    expect(partly.page.limitations[0]).toContain('Complete count: 40 of your conversations')
    const hidden = new Set(answers.filter(answer => closed.includes(answer.thread)).map(answer => 'chat_message:' + answer.message))
    expect(partly.page.threads).toHaveLength(40)
    expect(partly.page.threads.flatMap(thread => [thread.matched_message_ref, ...(thread.matched_message_refs as string[] ?? [])]).filter(ref => hidden.has(ref as string))).toEqual([])
    // One collective check answers for the page and for the conversations that move up into it.
    expect(partly.asked).toEqual([41])
    expect(partly.notice).toMatch(/^While this page was put together, 4 matching prior answers could not be verified and were left out\. That is not the number among all matches/)
    // Somebody else finds nothing of it.
    expect((await measured(randomUUID())).refs).toEqual([])
  })

  it('rechecks held ranks, recency positions and transcript text with the current actor and source', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    const long = 'Pagenova ' + 'ä'.repeat(12_456)
    const fixtures = [0, 1, 2].map(n => ({ n, thread: randomUUID(), message: randomUUID() }))
    for (const { n, thread, message } of fixtures) {
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
        VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,${'Page ' + n},'private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at)
        VALUES (${message}::uuid,${thread}::uuid,'user',${long},'2026-03-29T01:00:00Z'::timestamptz),
        (gen_random_uuid(),${thread}::uuid,'assistant','Response','2026-03-29T01:00:01Z'::timestamptz)`)
    }
    const dates = (await sql<{ id: string; updated: string }>`SELECT id, updated_at::text AS updated
      FROM chat_threads WHERE id=ANY(${fixtures.map(item => item.thread)}::uuid[]) ORDER BY updated_at DESC, id DESC`.execute(admin!)).rows
    const input = { tenantId, ownerUserId: owner, count: 1, since: dates.at(-1)!.updated }
    // No chat holds the second word, so none holds all of them and the further ones wait for their own page.
    const question = { ...input, question: 'Pagenova Drachenfels' }
    const db = getDatabase()
    const gateway = new ChatReadGatewayService(db)
    const context = { tenantId, userId: owner, tenantRole: 'user' as const, isPlatformAdmin: false }
    await withChatReadPages(() => runWithDatabaseTenantContext(context, async () => {
      // The exact end instant is excluded. It is the thread change, not the
      // earlier message creation instant on the Vienna daylight-saving boundary.
      const period = { ...question, until: dates[0]!.updated, count: 3 }
      for (const result of [await gateway.topicSearch(period), await gateway.threadRecency(period)]) {
        expect(result.threads.map(row => row.ref).sort()).toEqual(dates.slice(1).map(row => 'chat_thread:' + row.id).sort())
      }
      const activity = await gateway.threadRecency({
        tenantId, ownerUserId: owner, count: 3,
        activityMessageWindow: { from: '2026-03-29T01:59:59+01:00', through: '2026-03-29T03:00:00+02:00' },
      }, { kind: 'durable_source_page' })
      expect(activity.threads.map(row => row.ref).sort()).toEqual(dates.map(row => 'chat_thread:' + row.id).sort())
      const first = await gateway.topicSearch(question)
      expect(first.coverage).toMatchObject({ examined_count: 3, omitted_count: 2, shown_before: 0 })
      const resume = { ...question, continuationToken: first.continuation_token! }
      const second = await gateway.topicSearch(resume)
      expect(second.stage_timings).toMatchObject({ degraded: 1, semantic_used: 0 })
      expect(second.limitations.join(' ')).toContain('meaning-based matches may be missing')
      expect(second.coverage).toMatchObject({ shown_before: 1, omitted_count: 1 })
      // A token does not get old: what it continues is checked against the current content instead.
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(Date.now() + 26 * 60 * 60_000)
        expect((await gateway.topicSearch(resume)).threads).toEqual(second.threads)
      } finally { vi.useRealTimers() }
      await expect(gateway.topicSearch({ ...resume, question: 'Other' })).rejects.toMatchObject({ reason: 'query_mismatch' })
      await expect(gateway.topicSearch({ ...resume, includeArchived: false })).rejects.toMatchObject({ reason: 'query_mismatch' })
      await expect(gateway.topicSearch({ ...resume, ownerUserId: randomUUID() })).rejects.toMatchObject({ reason: 'unverified' })
      await expect(gateway.topicSearch({ ...resume, tenantId: randomUUID() })).rejects.toMatchObject({ reason: 'unverified' })

      const recency = await gateway.threadRecency(input)
      expect(recency.coverage.examined_count).toBe(3)
      const next = { ...input, continuationToken: recency.continuation_token! }
      const following = await gateway.threadRecency(next)
      expect(following.coverage.examined_count).toBe(2)
      const { thread, message } = fixtures.find(item => 'chat_thread:' + item.thread === following.threads[0]!.ref)!
      const original = { tenantId, ownerUserId: owner, threadId: thread, messageId: message }
      const preview = await gateway.transcript({ tenantId, ownerUserId: owner, threadId: thread })
      const firstPart = await gateway.transcript({ ...original, continuationToken: preview.threads[0]!.messages[0]!.content_token })
      const lastPart = await gateway.transcript({ ...original, continuationToken: firstPart.continuation_token })
      expect(firstPart.threads[0]!.messages[0]!.content + lastPart.threads[0]!.messages[0]!.content).toBe(long)
      expect((await gateway.transcript(original)).threads).toEqual(firstPart.threads)
      expect((await gateway.transcript({ ...original, ownerUserId: randomUUID() })).status).toBe('not_found')
      // The private ref can be transferred independently of the thread and
      // its transcript revision. A held topic page must no longer authorize it.
      const other = randomUUID()
      const heldId = String(second.threads[0]!.matched_message_ref).slice('chat_message:'.length)
      const heldThread = fixtures.find(item => item.message === heldId)!.thread
      const held = { tenantId, ownerUserId: owner, threadId: heldThread, messageId: heldId }
      const source = { tenantId, userId: owner, recordRefs: ['chat_message:' + heldId] }
      await run(sql`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash, visibility_scope, owner_user_id)
        VALUES (${tenantId}::uuid, 'chat_message', ${heldId}::uuid, repeat('b',64), 'scope', ${owner}::uuid)`)
      expect((await gateway.topicSearch(resume)).threads).toEqual(second.threads)
      expect(await gateway.refusedSourceRefs(source)).toEqual([])
      expect(await gateway.readSourceTitleMetadata(source)).toHaveLength(1)
      expect((await gateway.transcript(held)).status).toBe('success')
      await run(sql`UPDATE object_ref SET owner_user_id=${other}::uuid WHERE object_id=${heldId}::uuid`)
      await expect(gateway.topicSearch(resume)).rejects.toMatchObject({ reason: 'revision_changed' })
      expect(await gateway.refusedSourceRefs(source)).toEqual(source.recordRefs)
      expect(await gateway.readSourceTitleMetadata(source)).toEqual([])
      expect((await gateway.transcript(held)).status).toBe('not_found')
      expect((await gateway.transcript({ tenantId, ownerUserId: owner, anchorMessageId: heldId })).status).toBe('not_found')
      expect((await gateway.topicSearch(question)).coverage.examined_count).toBe(2)
      await run(sql`UPDATE object_ref SET owner_user_id=${owner}::uuid WHERE object_id=${heldId}::uuid`)
      expect((await gateway.transcript(held)).status).toBe('success')
      await run(sql`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash, visibility_scope, owner_user_id)
        VALUES (${tenantId}::uuid, 'chat_thread', ${thread}::uuid, repeat('c',64), 'private', ${owner}::uuid)`)
      const conversation = { tenantId, ownerUserId: owner, threadId: thread }
      const count = { ...conversation, aggregateOnly: true }
      const news = async () => (await gateway.periodNews(db, {
        tenantId, userId: owner, from: input.since, to: '2100-01-01T00:00:00Z',
      })).map(row => row.ref)
      expect(await news()).toContain('chat_thread:' + thread)
      expect((await gateway.transcript(count)).conversation_message_count).toBe(2)
      expect((await gateway.threadRecency(next)).threads).toEqual(following.threads)
      await run(sql`UPDATE object_ref SET owner_user_id=${other}::uuid WHERE object_id=${thread}::uuid`)
      expect(await news()).not.toContain('chat_thread:' + thread)
      expect((await gateway.transcript(conversation)).threads).toEqual([])
      expect(await gateway.transcript(count)).toMatchObject({ status: 'not_found', threads: [], conversation_message_count: null, excluded: null })
      expect((await gateway.transcript(original)).status).toBe('not_found')
      expect((await gateway.threadRecency(next)).coverage.examined_count).toBe(1)
      await expect(gateway.topicSearch(resume)).rejects.toMatchObject({ reason: 'revision_changed' })
      await run(sql`UPDATE object_ref SET owner_user_id=${owner}::uuid WHERE object_id=${thread}::uuid`)
      expect((await gateway.transcript(count)).conversation_message_count).toBe(2)
      await run(sql`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash, no_ai_usage)
        VALUES (${tenantId}::uuid, 'chat_message', ${message}::uuid, repeat('a',64), true)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
      expect((await gateway.transcript(original)).status).toBe('not_found')
      await expect(gateway.topicSearch(resume)).rejects.toMatchObject({ reason: 'revision_changed' })
      const after = await gateway.threadRecency(next)
      expect(after.coverage.examined_count).toBe(1)
      expect(after.skipped_short_thread_count).toBe(1)
      expect(after.threads[0]!.ref).not.toBe(following.threads[0]!.ref)
      await run(sql`UPDATE object_ref SET no_ai_usage=false, deleted_at=now() WHERE object_id=${message}::uuid`)
      expect((await gateway.transcript(original)).status).toBe('not_found')
      await run(sql`UPDATE object_ref SET deleted_at=NULL WHERE object_id=${message}::uuid`)
      await run(sql`UPDATE chat_messages SET content='Revised' WHERE id=${message}::uuid`)
      await expect(gateway.transcript({ ...original, continuationToken: firstPart.continuation_token })).rejects.toMatchObject({ reason: 'revision_changed' })
      expect((await gateway.transcript(original)).threads[0]!.messages[0]!.content).toBe('Revised')
      await run(sql`UPDATE chat_messages SET ai_context_enabled=false WHERE id=${message}::uuid`)
      expect((await gateway.transcript(original)).status).toBe('not_found')
    }))
  })

  it('counts only visible conversations moved ahead since page one for both recency positions', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    const ids = Array.from({ length: 5 }, () => randomUUID())
    const since = (await sql<{ at: string }>`SELECT clock_timestamp()::text AS at`.execute(admin!)).rows[0]!.at
    for (const thread of ids) {
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
        VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'Moving','private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content)
        VALUES (gen_random_uuid(),${thread}::uuid,'user','First'),(gen_random_uuid(),${thread}::uuid,'user','Second')`)
    }
    const input = { tenantId, ownerUserId: owner, count: 1, since }
    const gateway = new ChatReadGatewayService(getDatabase())
    const context = { tenantId, userId: owner, tenantRole: 'user' as const, isPlatformAdmin: false }
    await withChatReadPages(() => runWithDatabaseTenantContext(context, async () => {
      const first = await gateway.threadRecency(input, { kind: 'durable_source_page' })
      const before = await gateway.threadRecency({ ...input, count: 5 })
      const refs = before.threads.map(row => row.ref)
      expect(refs).toHaveLength(5)
      const next = { ...input, continuationToken: first.continuation_token! }
      const second = await gateway.threadRecency(next)
      expect(second.threads[0]!.ref).toBe(refs[1])
      const moved = refs[3]!.slice(12), hidden = refs[4]!.slice(12)
      await run(sql`UPDATE chat_threads SET updated_at=clock_timestamp() WHERE id=ANY(${[moved, hidden]}::uuid[])`)
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
        VALUES (${tenantId}::uuid,'chat_thread',${hidden}::uuid,repeat('e',64),true)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
      const resumed = await gateway.threadRecency({ ...input, continuationToken: second.continuation_token! })
      const server = await gateway.threadRecency(input, { kind: 'durable_source_page', resume: first.server_checkpoint! })
      expect(resumed.threads.map(row => row.ref)).toEqual([refs[2]])
      expect(resumed.coverage).toMatchObject({ examined_count: 1, has_more: false })
      expect(server.threads.map(row => row.ref)).toEqual([refs[1]])
      for (const page of [resumed, server]) {
        expect(page.skipped_short_thread_count).toBe(0)
        expect(page.limitations.join(' ')).toMatch(/1 conversation was updated since this list began.*without page next/)
      }
      const restart = await gateway.threadRecency({ ...input, count: 5 })
      expect(restart.threads.map(row => row.ref)).toEqual([refs[3], ...refs.slice(0, 3)])
    }))
  })

  async function listFixture() {
    const now = async () => (await sql<{ at: string }>`SELECT clock_timestamp()::text AS at`.execute(admin!)).rows[0]!.at
    const since = await now()
    const ids = Array.from({ length: 5 }, () => randomUUID())
    for (const id of ids) {
      await sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
        VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'List','private')`.execute(admin!)
      await sql`INSERT INTO chat_messages(id,thread_id,role,content)
        VALUES (gen_random_uuid(),${id}::uuid,'user','Zirbelkrone'),(gen_random_uuid(),${id}::uuid,'user','Second')`.execute(admin!)
    }
    const through = await now()
    await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_thread',${ids[4]}::uuid,repeat('e',64),true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`.execute(admin!)
    const write = (id: string) => sql`INSERT INTO chat_messages(id,thread_id,role,content)
      VALUES (gen_random_uuid(),${id}::uuid,'user','More')`.execute(admin!)
    const context = { tenantId, userId: owner, tenantRole: 'user' as const, isPlatformAdmin: false }
    const gateway = new ChatReadGatewayService(getDatabase())
    const read = <T>(fn: () => Promise<T>) => withChatReadPages(() => runWithDatabaseTenantContext(context, fn))
    return { gateway, ids, write, read, since, through }
  }

  it.each(['topic_search', 'thread_recency'] as const)('pages %s with count one when the current chat ranks first', async readMode => {
    const { gateway, ids, read, since } = await listFixture()
    await read(async () => {
      const input = { domain: 'chat' as const, tenantId, userId: owner, readMode, count: 1, dateRange: { from: since },
        answerContract: 'list' as const, question: 'Zirbelkrone Drachenfels' }
      const all = await new ChatReadAdapter(gateway).read({ ...input, count: 5 })
      const refs = all.records.map(row => String(row.ref))
      expect([...refs].sort()).toEqual(ids.slice(0, 4).map(id => 'chat_thread:' + id).sort())
      const adapter = new ChatReadAdapter(gateway, undefined, () => refs[0]!.slice(12))
      const deliveredChats = new Set<string>()
      let continuationToken: string | undefined
      for (const [index, ref] of refs.slice(1).entries()) {
        const page = await adapter.read({ ...input, continuationToken, deliveredChats })
        expect(page.records.map(row => row.ref)).toEqual([ref])
        expect(page.meta.coverage).toMatchObject({ returned_count: 1, examined_count: readMode === 'topic_search' ? 3 : 3 - index,
          has_more: index < 2 })
        if (readMode === 'topic_search') expect(page.meta.coverage.omitted_count).toBe(2 - index)
        expect(page.meta.limitations.join(' ')).toContain('The current chat is not listed')
        deliveredChats.add(deliveredMailKey({ ref }))
        continuationToken = page.meta.continuation.token ?? undefined
        expect(Boolean(continuationToken)).toBe(index < 2)
      }
    })
  })

  it('does not warn when only the current chat was updated between pages', async () => {
    const { gateway, ids, write, read, since } = await listFixture()
    await read(async () => {
      const adapter = new ChatReadAdapter(gateway, undefined, () => ids[0])
      const input = { domain: 'chat' as const, tenantId, userId: owner, readMode: 'thread_recency' as const,
        count: 1, dateRange: { from: since }, answerContract: 'list' as const }
      const first = await adapter.read(input)
      await write(ids[0]!)
      const page = await adapter.read({ ...input, continuationToken: first.meta.continuation.token! })
      expect(page.meta.limitations.join(' ')).not.toContain('since this list began')
      expect(page.meta.coverage).toMatchObject({ examined_count: 2, returned_count: 1 })
    })
  })

  it('distinguishes previously delivered chats from unlisted updates and states uncertainty without a record', async () => {
    const { gateway, write, read, since } = await listFixture()
    await read(async () => {
      const input = { tenantId, ownerUserId: owner, since, count: 2 }
      const first = await gateway.threadRecency(input)
      const next = { ...input, continuationToken: first.continuation_token! }
      const rest = await gateway.threadRecency(next)
      const deliveredChats = new Set(first.threads.map(row => deliveredMailKey({ ref: row.ref })))
      await write(first.threads[0]!.ref.slice(12))
      const continued = await new ChatReadAdapter(gateway).read({ domain: 'chat', tenantId, userId: owner,
        readMode: 'thread_recency', count: 2, dateRange: { from: since }, answerContract: 'list',
        continuationToken: next.continuationToken, deliveredChats })
      expect(continued.records).toEqual(rest.threads)
      expect(continued.meta.limitations.join(' ')).not.toContain('since this list began')
      const uncertain = await gateway.threadRecency(next)
      expect(uncertain.limitations.join(' ')).toContain('may have been listed earlier')
      await write(rest.threads[1]!.ref.slice(12))
      const missing = await gateway.threadRecency({ ...next, deliveredChats })
      expect(missing.threads).toEqual(rest.threads.slice(0, 1))
      expect(missing.limitations.join(' ')).toMatch(/1 conversation was updated since this list began.*not yet shown.*without page next/)
    })
  })

  it('keeps a fixed message window unchanged after later writes without an update warning', async () => {
    const { gateway, read, write, since, through } = await listFixture()
    await read(async () => {
      const input = { tenantId, ownerUserId: owner, count: 2, activityMessageWindow: { from: since, through } }
      const first = await gateway.threadRecency(input, { kind: 'durable_source_page' })
      const next = { kind: 'durable_source_page' as const, resume: first.server_checkpoint! }
      const rest = await gateway.threadRecency(input, next)
      await write(first.threads[0]!.ref.slice(12))
      const page = await gateway.threadRecency(input, next)
      expect(page.threads).toEqual(rest.threads)
      expect(page.threads).toHaveLength(2)
      expect(page.limitations.join(' ')).not.toMatch(/since this list began|when this list began|without page next/)
      expect(next.resume.position).not.toHaveProperty('startedAt')
    })
  })
})
