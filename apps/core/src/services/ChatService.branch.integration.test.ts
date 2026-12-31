/**
 * Copying a chat: branch, answer variant and duplicate share one copy. Against the real schema,
 * with a source that has everything the copy reads: a message superseded by a later one (the
 * foreign key is immediate), every jsonb column, attachments and broker sessions.
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { ChatService } from './ChatService'

const url = process.env.TEST_DATABASE_URL
vi.hoisted(() => { process.env.DATABASE_URL ??= process.env.TEST_DATABASE_URL })

const tenantId = randomUUID(), userId = randomUUID(), agentId = randomUUID(), threadId = randomUUID()
const ids = { question: randomUUID(), handoff: randomUUID(), answer: randomUUID(), followUp: randomUUID(), followUpAnswer: randomUUID() }
const selectedModel = 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g'

const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
// The service reads and writes as Core does: the restricted role, scoped to this tenant and reader.
const db = url ? new Kysely<Database>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 3,
  options: `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.is_platform_admin=false` }) }) }) : null

/** The copied rows in order, with each link named by the content it points at. */
async function copied(copyId: string) {
  const { rows } = await sql<{ content: string; linked_to: string | null }>`
    SELECT message.content, superseder.content AS linked_to
    FROM chat_messages AS message
    LEFT JOIN chat_messages AS superseder ON superseder.id = message.superseded_by_message_id
      AND superseder.thread_id = message.thread_id
    WHERE message.thread_id = ${copyId}::uuid ORDER BY message.created_at, message.id`.execute(admin!)
  return rows.map(row => [row.content, row.linked_to])
}

const linked = [['question', null], ['handoff', 'answer'], ['answer', null]]

const entities = [{ type: 'contact', id: 'c-1', name: 'Muster "AG", {Wien}' }]
const aiSettings = { reasoning_effort: 'high' }
const snippets = [{ id: 's-1', text: 'a snippet with "quotes", {braces} and \\ backslash' }]
const sources = [{ title: 'Price list', url: 'https://example.com/a,b', purpose: 'source', evidence_ids: ['e-1', 'e-2'] }]
const attachmentData = { label: 'run', steps: [1, 2], nested: { list: ['a'] } }
/** Both shapes a live session has: with source references and state, and with empty lists. */
const sessions = [
  { goal: 'empty lists', capability_refs_json: [], state_json: {}, summary_json: {}, source_refs_json: [] },
  { goal: 'read the invoices', capability_refs_json: [{ id: 'moco.invoice.semantic', version: '1.0.0' }],
    state_json: { record_refs: ['moco:invoice:42'] }, summary_json: { status: 'success', counts: [1] },
    source_refs_json: [{ kind: 'uconnector_connection', entity_id: 'connection-1' }] },
]

/** Every stored value a copy takes over, without the ids and the sender the copy sets itself. */
async function contents(id: string) {
  const { rows } = await sql<{ value: unknown }>`
    SELECT jsonb_build_object(
      'thread', (SELECT jsonb_build_object('entities', detected_entities, 'ai_settings', ai_settings)
        FROM chat_threads WHERE id = ${id}::uuid),
      'messages', (SELECT jsonb_agg(jsonb_build_object('content', content, 'used_snippets', coalesce(used_snippets, '[]'),
          'sources', coalesce(sources, '[]'), 'params', message_params - 'sender' - 'copied_from') ORDER BY created_at, id)
        FROM chat_messages WHERE thread_id = ${id}::uuid),
      'attachments', (SELECT jsonb_agg(jsonb_build_object('on', m.content, 'type', a.type, 'ref', a.ref_id,
          'name', a.filename_snapshot, 'metadata', a.metadata_json) ORDER BY m.created_at, a.display_order)
        FROM chat_message_attachments a JOIN chat_messages m ON m.id = a.message_id WHERE m.thread_id = ${id}::uuid),
      'sessions', (SELECT jsonb_agg(jsonb_build_object('goal', goal, 'capability_refs_json', capability_refs_json,
          'state_json', state_json, 'summary_json', summary_json, 'source_refs_json', source_refs_json) ORDER BY goal)
        FROM tool_broker_session WHERE chat_thread_id = ${id}::uuid)
    ) AS value`.execute(admin!)
  return rows[0]!.value as { thread: unknown; messages: unknown[]; attachments: unknown[] | null; sessions: unknown[] | null }
}

/** The copy holds the source's values for its first `messages` messages, and every session forked. */
async function expectEverything(copyId: string, messages: number) {
  const [source, copy] = [await contents(threadId), await contents(copyId)]
  expect(copy.thread).toEqual({ entities, ai_settings: aiSettings })
  expect(copy.messages).toEqual(source.messages.slice(0, messages))
  expect(copy.attachments).toEqual(source.attachments)
  expect(copy.sessions).toEqual(sessions)
  const { rows } = await sql<{ forked: string }>`
    SELECT count(*) AS forked FROM tool_broker_session_event e JOIN tool_broker_session s ON s.id = e.session_id
    WHERE s.chat_thread_id = ${copyId}::uuid AND e.event_type = 'session.forked'`.execute(admin!)
  expect(Number(rows[0]!.forked)).toBe(sessions.length)
}

describe.skipIf(!url)('copying a chat with a superseded message', () => {
  beforeAll(async () => {
    const run = (statement: ReturnType<typeof sql>) => statement.execute(admin!)
    await run(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'Branch copy')`)
    await run(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password)
      VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`)
    await run(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name)
      VALUES (${agentId}::uuid,${tenantId}::uuid,'branch-copy','communicator',${'branch-' + agentId},'SARA')`)
    await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,detected_entities,ai_settings)
      VALUES (${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'Source',${JSON.stringify(entities)}::jsonb,${JSON.stringify(aiSettings)}::jsonb)`)
    const answered = JSON.stringify({ answered_by: JSON.stringify({ provider: 'deepseek', model: 'deepseek-flash',
      model_label: 'Flash', preset: null, prompt_id: 'p', thinking_enabled: null, thinking_effort: null, thinking_budget: null,
      failed_over_from: { model: 'deepseek-flash', reason: 'PROVIDER_TIMEOUT', model_id: selectedModel } }) })
    const rows = [
      [ids.question, 'user', 'question', 'plain', null, '{}'],
      [ids.handoff, 'system', 'handoff', 'background_handoff', 'chat.runtime.backgroundHandoff', '{}'],
      [ids.answer, 'assistant', 'answer', 'plain', null, '{}'],
      [ids.followUp, 'user', 'follow up', 'plain', null, '{}'],
      [ids.followUpAnswer, 'assistant', 'follow up answer', 'plain', null, answered],
    ] as const
    for (const [index, [id, role, content, semanticType, key, params]] of rows.entries()) {
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content,semantic_type,message_key,message_params,created_at)
        VALUES (${id}::uuid,${threadId}::uuid,${role},${content},${semanticType},${key},${params}::jsonb,
          ${new Date(Date.UTC(2026, 11, 29, 10, index))}::timestamptz)`)
    }
    await run(sql`UPDATE chat_messages SET superseded_by_message_id=${ids.answer}::uuid WHERE id=${ids.handoff}::uuid`)
    await run(sql`UPDATE chat_messages SET used_snippets=${JSON.stringify(snippets)}::jsonb, sources=${JSON.stringify(sources)}::jsonb,
      message_params=message_params || ${JSON.stringify({ details: 'how, {why}' })}::jsonb WHERE id=${ids.answer}::uuid`)
    // On the first message, so that every bound below has them. A private chat's own run references.
    for (const [order, type, name] of [[0, 'run', null], [1, 'evidence_research', 'dossier "A", {1}']] as const) {
      await run(sql`INSERT INTO chat_message_attachments(tenant_id,message_id,type,ref_id,display_order,filename_snapshot,metadata_json)
        VALUES (${tenantId}::uuid,${ids.question}::uuid,${type},${randomUUID()}::uuid,${order},${name},${JSON.stringify(attachmentData)}::jsonb)`)
    }
    // Saved before the follow up, so an answer variant of it takes them along too.
    for (const session of sessions) {
      await run(sql`INSERT INTO tool_broker_session(tenant_id,chat_thread_id,status,goal,capability_refs_json,state_json,summary_json,source_refs_json,expires_at,updated_at)
        VALUES (${tenantId}::uuid,${threadId}::uuid,'idle',${session.goal},${JSON.stringify(session.capability_refs_json)}::jsonb,
          ${JSON.stringify(session.state_json)}::jsonb,${JSON.stringify(session.summary_json)}::jsonb,
          ${JSON.stringify(session.source_refs_json)}::jsonb, now() + interval '1 day', ${new Date(Date.UTC(2026, 11, 29, 9))}::timestamptz)`)
    }
    await run(sql`INSERT INTO chat_turn(tenant_id,thread_id,user_message_id,final_message_id,requested_by_user_id,agent_id,status)
      VALUES (${tenantId}::uuid,${threadId}::uuid,${ids.followUp}::uuid,${ids.followUpAnswer}::uuid,${userId}::uuid,${agentId}::uuid,'completed')`)
    await run(sql`UPDATE chat_messages SET chat_turn_id=(SELECT id FROM chat_turn WHERE thread_id=${threadId}::uuid)
      WHERE id IN (${ids.followUp}::uuid,${ids.followUpAnswer}::uuid)`)
  })
  afterAll(async () => { await db?.destroy(); await admin?.destroy() })

  const branch = (untilMessageId: string) =>
    new ChatService(db!).branchThread(threadId, tenantId, { until_message_id: untilMessageId }, userId)

  it('branches after the superseding message and keeps the link', async () => {
    const copy = await branch(ids.answer)
    expect(copy).toMatchObject({ title: 'Branch - Source', visibility: 'private' })
    expect(await copied(copy.id)).toEqual(linked)
    await expectEverything(copy.id, 3)
  })

  it('branches before the superseding message: the row has no link and stays visible', async () => {
    const copy = await branch(ids.handoff)
    expect(await copied(copy.id)).toEqual([['question', null], ['handoff', null]])
    await expectEverything(copy.id, 2)
  })

  it('copies the same way for an answer variant', async () => {
    const { thread } = await new ChatService(db!)
      .branchForAnswerRetry(threadId, tenantId, userId, ids.followUpAnswer, randomUUID())
    expect(await copied(thread.id)).toEqual([...linked])
    await expectEverything(thread.id, 3)
  })

  it('copies the same way for a duplicate, and once per key', async () => {
    const input = { title: 'Copy', idempotencyKey: randomUUID() }
    const first = await new ChatService(db!).duplicateThread(threadId, tenantId, userId, input)
    const again = await new ChatService(db!).duplicateThread(threadId, tenantId, userId, input)
    expect(again.id).toBe(first.id)
    expect(await copied(first.id)).toEqual([...linked, ['follow up', null], ['follow up answer', null]])
    await expectEverything(first.id, 5)
  })
})
