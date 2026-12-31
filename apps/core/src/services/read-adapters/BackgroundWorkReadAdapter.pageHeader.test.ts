import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
const sessionId = '62000000-0000-4000-8000-000000000001'
const threadId = '63000000-0000-4000-8000-000000000001'
const taskId = '64000000-0000-4000-8000-000000000001'
const settings = { schema: 'sara.proactive.settings.v1', enabled: true, interval_minutes: 30,
  wake_prompt: 'TEST owner wake instruction', thread_id: threadId, session_id: sessionId,
  agent_id: '65000000-0000-4000-8000-000000000001' }
// The verified proactive session binding resolves through the tenant pool, which needs a test
// database; this file isolates the page shape and stubs only that one binding lookup.
vi.mock('../ProactivePolicy', async importOriginal => ({
  ...(await importOriginal<typeof import('../ProactivePolicy')>()),
  readProactiveBinding: async () => ({ userId, settings, agentLoopVersion: 'current' }),
}))
import { BackgroundWorkReadAdapter, readBackgroundActions, readBackgroundMessages } from './BackgroundWorkReadAdapter'
import { TOOL_DIRECTORY_TEXTS } from '../../ai-employees/canonical/catalog/directoryTexts'

const scope = { tenantId, userId, count: 1 }
function action(index: number, tool_key = 'task_create') {
  return { id: `70000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    at: `2026-11-02T07:43:${String(20 - index).padStart(2, '0')}.123456Z`, tool_key,
    input_json: { title: 'Stored private title must not leak' }, normalized_input_json: null,
    result_json: { tool_result: JSON.stringify({ status: 'success', task: { id: taskId } }) },
    result_status: 'success', action_log_id: null, action_status: null, action_result: null, trigger: 'heartbeat' }
}
function fixture(options: { rows?: ReturnType<typeof action>[]; excerpts?: any[] } = {}) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_settings"')) return { rows: [{ value: settings, user_id: userId }] }
    if (query.sql.includes('from "object_ref"')) return { rows: [] }
    if (query.sql.includes('WITH actions AS')) {
      const rows = options.rows ?? [action(1)]
      return { rows: [{ entries: rows, total_count: rows.length }] }
    }
    if (query.sql.includes('messages AS NOT MATERIALIZED')) {
      const entries = options.excerpts ?? []
      return { rows: [{ entries, total_count: entries.length, search_fallback: false }] }
    }
    return { rows: [] }
  }, streamQuery: async function* () { yield* []; throw new Error('unused') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  // The page helper prefers the scope transaction over the tenant pool; this dummy query builder
  // stands in for that transaction so no pooled connection is opened.
  Object.defineProperty(db, 'isTransaction', { value: true })
  return { db, queries }
}
const readable = vi.fn(async (ref: string) => ({ ref, title: 'NORPRO synthetic task', href: `/tasks?task=${taskId}` }))

describe('Action page header and excerpt citation', () => {
  it('names each tool description once for the page and keeps tool plus object title per row', async () => {
    const { db } = fixture({ rows: [action(1), action(2, 'note_create')] })
    const adapter = new BackgroundWorkReadAdapter(db, { readObject: readable })
    const result = await adapter.read({ ...scope, domain: 'my_background_work', readMode: 'actions', count: 2, answerContract: 'list' } as never)
    const records = result.records as Array<Record<string, any>>
    expect(records.map(row => row.tool)).toEqual(['task_create', 'note_create'])
    expect(records.every(row => !('tool_display_name' in row))).toBe(true)
    expect(records.every(row => row.object?.title === 'NORPRO synthetic task')).toBe(true)
    expect(result.meta.tool_descriptions).toEqual({ task_create: TOOL_DIRECTORY_TEXTS.task_create.en,
      note_create: TOOL_DIRECTORY_TEXTS.note_create.en })
    const wire = JSON.stringify(result)
    expect(wire.split(TOOL_DIRECTORY_TEXTS.task_create.en).length - 1).toBe(1)
    expect(wire.split(TOOL_DIRECTORY_TEXTS.note_create.en).length - 1).toBe(1)
  })
  it('keeps the per-row description for the wake and briefing callers that share this reader', async () => {
    const { db } = fixture({ rows: [action(1)] })
    const page = await readBackgroundActions(db, scope, { readObject: readable })
    expect(page.records[0]!.tool_display_name).toBe(TOOL_DIRECTORY_TEXTS.task_create.en)
    expect(page).not.toHaveProperty('tool_descriptions')
  })
  it('marks a truncated excerpt in its citation line and keeps the existing full-text path', async () => {
    const long = 'x'.repeat(400)
    const { db } = fixture({ excerpts: [
      { id: '72000000-0000-4000-8000-000000000001', thread_id: threadId, at: '2026-11-02T07:43:19.123456Z',
        content: long, excerpt_content: long, hit_at: 0, rank: 0, revision: '1', trigger: null },
      { id: '72000000-0000-4000-8000-000000000002', thread_id: threadId, at: '2026-11-02T07:43:18.123456Z',
        content: 'Kurzer Text', excerpt_content: 'Kurzer Text', hit_at: 0, rank: 0, revision: '1', trigger: null },
    ] })
    const page = await readBackgroundMessages(db, { ...scope, count: 2 })
    const [cut, whole] = page.records
    expect(cut!.text_truncated).toBe(true)
    expect(cut!.citation).toContain('text_truncated: true')
    expect(cut!.source_detail?.continuation_token).toBeTruthy()
    expect(whole!.text_truncated).toBe(false)
    expect(whole!.citation).not.toContain('text_truncated')
  })
})