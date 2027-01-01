import { fromStoredThought, toStoredThought, thoughtProgressAge } from './ProactiveThoughtAge'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { renderChatMemoryForModel } from '../ai-employees/canonical/sources/chat/chatMemoryModelView'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { ProactiveThoughtService, readChatThoughtContext, readChatThoughtProvenance,
  resolveStoredThoughtOrigins, type ProactiveThought } from './ProactiveThoughtService'

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused'
})
vi.mock('./CompanionService', () => ({ COMPANION_KEY: 'sara.companion' }))
vi.mock('./ProactiveService', () => ({
  ProactiveService: class { async getOrInitializeSettings() {} },
}))

const id = (n: number) => `12345678-0000-4000-8000-${String(n).padStart(12, '0')}`
const scope = { tenantId: id(1), userId: id(2) }
const threadId = id(3), messageId = id(4), turnId = id(5), sessionId = id(6), runId = id(7)
const bindingThreadId = id(8)
const at = new Date('2026-12-02T09:00:00Z')
const run = { sessionId, runId }
const source = {
  id: messageId, title: 'Thought source', category: null as string | null, visibility: 'private',
  role: 'user', message_params: { sender: { class: 'owner', role: undefined as string | undefined } },
  created_at: at, content_prefix: 'One thought', sender_cutoff: null,
}

function thought(n: number, originClass?: ProactiveThought['origin']['class'], state: ProactiveThought['state'] = 'open'): ProactiveThought {
  return {
    schema: 'sara.topic.v1', n, title: 'Review the source', state, importance: 'normal', importance_reason: null,
    why: null, progress: null, sources: [], findings: [],
    origin: { kind: 'Chat', title: source.title, at: at.toISOString(), speaker: 'Owner',
      thread_id: threadId, message_id: messageId, turn_id: turnId,
      ...(originClass && { class: originClass, thread_category: null }) },
  }
}

function fixture(options: { message?: typeof source; threads?: Map<string, { title: string; category: string | null }>;
  thoughts?: ProactiveThought[]; readableSource?: boolean; plannerBinding?: boolean
  insertFailure?: () => Error | undefined } = {}) {
  const rows = [...(options.thoughts ?? [])]
  const queries: CompiledQuery[] = []
  const inserted: ProactiveThought[] = []
  const message = options.message ?? source
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('jsonb_to_recordset')) {
      if (options.readableSource === false) return { rows: [] }
      const refs = JSON.parse(query.parameters.find(value => typeof value === 'string' && value.startsWith('[{')) as string) as
        { position: number; thread_id: string; message_id: string }[]
      return { rows: refs.filter(ref => ref.thread_id === threadId && ref.message_id === message.id)
        .map(ref => ({ ...message, position: ref.position })) }
    }
    if (query.sql.includes('from "chat_turn"') && query.parameters.includes(turnId))
      return { rows: query.parameters.includes(scope.userId) ? [{ user_message_id: message.id }] : [] }
    if (query.sql.includes('as "content_prefix"'))
      return { rows: options.readableSource === false ? [] : [message] }
    if (query.sql.startsWith('select "message"."id", "message"."thread_id"'))
      return { rows: query.parameters.includes(message.id) && options.readableSource !== false
        ? [{ id: message.id, thread_id: threadId }] : [] }
    if (query.sql.includes('from "user_settings"') && query.parameters.includes('sara.proactive'))
      return { rows: [{ thread_id: bindingThreadId, user_id: scope.userId,
        value: { thread_id: bindingThreadId, session_id: sessionId, agent_id: id(9), interval_minutes: 30 } }] }
    if (query.sql.includes('from "agent_session" as "session"')) return { rows: [{ id: sessionId }] }
    if (query.sql.includes('from "chat_threads" as "thread"') && query.parameters.includes('chat.planner_thread'))
      return { rows: options.plannerBinding ? [{ id: sessionId }] : [] }
    if (query.sql.includes('from "chat_threads" as "thread"')) {
      const target = [...(options.threads ?? [])].find(([id]) => query.parameters.includes(id))
      return { rows: target && query.parameters.includes(scope.userId)
        ? [{ ...target[1], id: target[0], owner_user_id: scope.userId }] : [] }
    }
    if (query.sql.includes('SELECT count(*) AS total_count FROM messages')) return { rows: [{ total_count: 0 }] }
    if (query.sql.includes('from "agent_session_pending_event"') && query.parameters.includes('proactive.topic'))
      return { rows: rows.map(event_payload => ({ id: id(100 + event_payload.n), event_payload })) }
    if (query.sql.startsWith('insert into "agent_session_pending_event"')) {
      const failure = options.insertFailure?.()
      if (failure) throw failure
      const payload = query.parameters.find(value => typeof value === 'object' && value && 'schema' in value) as ProactiveThought
      rows.push(payload)
      inserted.push(payload)
    }
    return { rows: [] }
  }, streamQuery: async function* () { yield* [] } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, inserted, queries }
}

it.each([
  { name: 'a statement limit', codes: ['57014'], saved: true },
  { name: 'a lock limit', codes: ['55P03'], saved: true },
  { name: 'the same limit twice', codes: ['57014', '57014'], saved: false },
  { name: 'another database error', codes: ['23505'], saved: false },
])('writes the thought once more only when a write limit cancels it ($name)', async ({ codes, saved }) => {
  const pending = [...codes]
  const { db, inserted } = fixture({ insertFailure: () => {
    const code = pending.shift()
    return code ? Object.assign(new Error('TEST write cancelled'), { code }) : undefined
  } })
  const provenance = { origin: { ...thought(1).origin, class: 'owner' as const, thread_category: null }, sources: [], sharedChat: false }
  const result = new ProactiveThoughtService(db).save(scope, { title: 'TEST saved thought' }, provenance, run)
  if (saved) await expect(result).resolves.toMatchObject({ topic: 'T1', outcome: 'executed' })
  else await expect(result).rejects.toMatchObject({ code: codes.at(-1) })
  expect(inserted).toHaveLength(saved ? 1 : 0)
})

it('round-trips an older thought without changing fragment offsets or promoting an unverified finding', () => {
  const stored = { thoughts: [{ statement: 'TEST: awaiting evidence.' }], ...thought(1), progress: null }
  const internal = fromStoredThought(stored)
  expect(internal.unverifiedFindings).toEqual(stored.thoughts)
  expect(internal.findings).toEqual([])
  expect(thoughtProgressAge(internal, at.getTime())).toBeNull()
  expect(JSON.stringify(toStoredThought(internal))).toBe(JSON.stringify(stored))
})

describe('Thought origin', () => {
  it.each([
    ['owner', 'owner', undefined, null, 'Ordinary thread', 'Source', false],
    ['test', 'owner_delegate', 'planner', 'dev_control', 'Ordinary thread', 'Source', false],
    ['test', 'owner', undefined, null, 'TEST thread', 'Source', false],
    ['test', 'agent', 'planner', null, 'Ordinary thread', 'TEST', false],
    ['owner', 'owner', undefined, '', 'TESTING', 'TESTIMONY', false],
    ['planner', 'machine', 'planner', null, 'Ordinary thread', 'Source', true],
    ['planner', 'agent', undefined, null, 'Ordinary thread', 'Source', false],
    ['planner', 'owner', undefined, 'dev_control', 'Ordinary thread', 'Source', false],
    ['system', 'machine', undefined, null, 'Ordinary thread', 'Source', false],
    ['system', 'self', undefined, null, 'Ordinary thread', 'Source', true],
  ] as const)('resolves %s from persisted sender, thread and source marker (%s/%s/%s/%s/%s/%s)',
    async (originClass, sender, role, category, title, content_prefix, proactive) => {
      const { db, queries } = fixture({ message: { ...source, category, title, content_prefix,
        message_params: { sender: { class: sender, role } } } })
      const result = await readChatThoughtProvenance(db, scope, threadId, turnId, sessionId, proactive)
      expect(result?.origin).toMatchObject({ class: originClass, thread_category: category, message_id: messageId })
      expect(queries[1]?.sql).toContain('left(message.content, 10)')
      expect(queries[1]?.sql).not.toContain('"message"."content"')
    })

  it('projects old source pairs in one read and leaves inaccessible or mismatched sources unknown', async () => {
    const first = thought(1), second = thought(2)
    second.origin.thread_id = bindingThreadId
    const { db, queries } = fixture({ message: { ...source, content_prefix: 'TEST' } })
    expect(await resolveStoredThoughtOrigins(db, scope, [first, second])).toMatchObject([
      { class: 'test', thread_category: null }, { class: 'unknown', thread_category: null },
    ])
    expect(queries).toHaveLength(1)
    expect(first.origin).not.toHaveProperty('class')
    const denied = fixture({ readableSource: false })
    expect(await resolveStoredThoughtOrigins(denied.db, scope, [first])).toMatchObject([{ class: 'unknown' }])
    expect(await readChatThoughtProvenance(denied.db, scope, threadId, turnId, sessionId, false)).toBeNull()
  })

  it('creates a separate TEST thought for a matching title and keeps the original group in the owner receipt', async () => {
    const owner = thought(1)
    const { db, inserted, queries } = fixture({ thoughts: [owner] })
    const ordinary = { origin: { ...owner.origin, class: 'owner' as const, thread_category: null }, sources: [], sharedChat: false }
    const test = { ...ordinary, origin: { ...ordinary.origin, class: 'test' as const } }
    const service = new ProactiveThoughtService(db)
    const created = await service.save(scope, { title: owner.title }, test, run)
    expect(created).toMatchObject({ topic: 'T2', total_topics: 1, open_topics: [{ topic: 'T2', title: owner.title }] })
    expect(inserted).toMatchObject([{ n: 2, origin: { class: 'test' } }])
    const unchanged = await service.save(scope, { title: owner.title }, ordinary, run)
    expect(unchanged).toMatchObject({ topic: 'T1', outcome: 'executed_no_effect',
      total_topics: 1, open_topics: [{ topic: 'T1', title: owner.title }] })
    expect(owner.origin).not.toHaveProperty('class')
    const sourceQueries = queries.filter(query => query.sql.includes('jsonb_to_recordset'))
    expect(sourceQueries).toHaveLength(2)
    expect(sourceQueries[0]?.sql).toContain('source.no_ai_usage')
    expect(sourceQueries[0]?.parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId]))
  })

  it.each([
    ['Owner thread', null, false, [1, 4], [2], 0, 3],
    ['TEST own thread', null, false, [1, 3, 4], [2, 5], 1, undefined],
    ['Planner thread', 'dev_control', false, [1, 3, 4], [2, 5], 1, undefined],
    ['Bound Planner thread', null, true, [1, 3, 4], [2, 5], 1, undefined],
  ] as const)('projects active, completed and count for %s', async (title, category, plannerBinding, active, local, other, count) => {
    const thoughts = [thought(1), thought(2, 'owner', 'done'), thought(3, 'test'), thought(4, 'system'),
      thought(5, 'planner', 'done'), thought(6, 'test', 'done')]
    thoughts[5]!.origin.thread_id = bindingThreadId
    const { db, queries } = fixture({ thoughts, plannerBinding, threads: new Map([[threadId, { title, category }]]) })
    const context = await runWithDatabaseTenantContext(scope, () => db.transaction().execute(trx =>
      readChatThoughtContext(trx, { ...scope, threadId })))
    expect(context?.active.map(row => row.topic)).toEqual(active.map(n => `T${n}`))
    expect(context?.completed_here.map(row => row.topic)).toEqual(local.map(n => `T${n}`))
    expect(context?.other_completed).toBe(other)
    expect(context?.activity?.topic_count).toBe(active.length + local.length + other)
    expect(context?.other_origin?.count).toBe(count)
    if (count) expect(renderChatMemoryForModel(`${JSON.stringify({ topics: context })}\n{}`, { handles: true }))
      .toContain(`+${count} more thoughts from planner or TEST sources (read: workspace_read domain=my_background_work read_mode=topics).`)
    expect(queries.filter(query => query.sql.includes('jsonb_to_recordset'))).toHaveLength(1)
    const foreign = { tenantId: scope.tenantId, userId: id(42) }
    expect(await runWithDatabaseTenantContext(foreign, () => db.transaction().execute(trx =>
      readChatThoughtContext(trx, { ...foreign, threadId })))).toBeUndefined()
  })
})

it('fills only empty stored progress and never replaces an existing thought by number or by title', async () => {
  const owner = { ...thought(1, 'owner'), progress: 'Prior work', importance_reason: 'Due today' }
  const provenance = { origin: { ...owner.origin, class: 'owner' as const, thread_category: null }, sources: [], sharedChat: false }
  const { db, inserted, queries } = fixture({ thoughts: [owner] })
  for (const selector of [{ topic: 'T1' }, { title: owner.title }]) {
    await expect(new ProactiveThoughtService(db).save(scope, { ...selector, progress_note: 'Resume' }, provenance, run))
      .rejects.toThrow('use progress for an explicit update')
  }
  expect(inserted).toEqual([])
  expect(queries.some(q => q.sql.startsWith('update "agent_session_pending_event"'))).toBe(false)
  const empty = fixture({ thoughts: [{ ...owner, progress: null }] })
  const receipt = await new ProactiveThoughtService(empty.db).save(scope, { topic: 'T1', progress_note: 'Resume' }, provenance, run)
  expect(receipt).toMatchObject({ topic: 'T1', progress: 'Resume', argument_repairs: [{ kind: 'progress_note' }] })
})
