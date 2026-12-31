import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
const ports = vi.hoisted(() => ({ snapshot: vi.fn() }))
vi.mock('./ProactiveDelta', () => ({ snapshotProactiveSourceDisclosure: ports.snapshot }))
import { captureProactiveOwnerMessages } from './ProactiveOwnerMessages'
import { formatProactiveWakeText } from './ProactiveWakeText'
const through = new Date('2026-11-06T01:00:00Z')
const scope = { tenantId: 'tenant', userId: 'owner', threadId: 'background', sessionId: 'session' }
const row = { id: 'message', thread_id: 'chat', created_at: new Date('2026-11-05T20:01:00Z'), content: 'Der Vertrag ist erledigt.' }
function fixture(rows = [row], fail = false, marker: Date | null = null) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (fail) throw new Error('read unavailable')
    if (query.sql.includes('"agent_session_context_block"')) return { rows: marker ? [{ created_at: marker }] : [] }
    const dates = query.parameters.filter(value => value instanceof Date) as Date[]
    return { rows: rows.filter(row => row.created_at > dates[0]! && row.created_at <= dates[1]!) }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}
beforeEach(() => {
  vi.clearAllMocks()
  ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref,
    { content_hash: createHash('sha256').update(row.content).digest('hex') } ])))
})
describe('10.57 13a owner messages in B wake', () => {
  it('uses a complete 24h owner-only query with current AI and deletion gates', async () => {
    const f = fixture(), captured = await captureProactiveOwnerMessages(f.db, scope, through)
    expect(captured.status).toBe('complete')
    expect(f.queries[0]!.sql).toContain("NOT (checkpoint.metadata ? 'compact_view')")
    const { sql, parameters } = f.queries[1]!
    for (const predicate of ['"thread"."tenant_id" =', '"thread"."owner_user_id" =', '"thread"."visibility" =',
      '"message"."role" =', '"message"."semantic_type" =', '"message"."deleted_at" is null',
      '"message"."superseded_by_message_id" is null', '"message"."ai_context_enabled" =',
      "wake.event_type = 'proactive.wakeup'", "wake.event_payload->>'message_id' = message.id::text", 'withheld.no_ai_usage', 'withheld.deleted_at IS NOT NULL', '"message"."created_at" >', '"message"."created_at" <='])
      expect(sql).toContain(predicate)
    expect(parameters).toEqual(expect.arrayContaining(['tenant', 'owner', 'private', 'user', 'plain', true,
      new Date('2026-11-05T01:00:00Z'), through]))
    expect(sql).not.toMatch(/limit|offset/i)
    const wake = formatProactiveWakeText({ owner_messages: captured })
    expect(wake).toContain('OWNER 2026-11-05T20:01:00.000Z; chat_message:message; chat_thread:chat: "Der Vertrag ist erledigt."')
  })
  it('keeps originals complete while bounding every wake body and disclosing the full transcript', async () => {
    const content = row.content + ' x'.repeat(10000), f = fixture(Array.from({ length: 40 }, (_, n) => ({ ...row, id: String(n), content })))
    ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref,
      { content_hash: createHash('sha256').update(content).digest('hex') } ])))
    const captured = await captureProactiveOwnerMessages(f.db, scope, through)
    expect(captured.messages).toHaveLength(40)
    expect(captured.messages.at(-1)?.content).toBe(content)
    const wake = formatProactiveWakeText({ owner_messages: captured })
    expect(wake).not.toContain(JSON.stringify(content))
    expect(wake).toContain('full text via workspace_read chat_message:')
    expect(wake).toContain('domain=chat read_mode=transcript record_ref=chat_thread:background')
    expect(wake.length).toBeLessThanOrEqual(55_000)
  })
  it.each([null, new Date('2026-11-04T20:00:00Z'), new Date('2026-11-05T22:00:00Z')])('uses the later of the marker and 24h and scopes the marker to the bound owner B: %s', async marker => {
    const f = fixture([row], false, marker)
    const captured = await captureProactiveOwnerMessages(f.db, scope, through)
    const expected = marker && marker > new Date('2026-11-05T01:00:00Z') ? marker : new Date('2026-11-05T01:00:00Z')
    expect(captured.from).toBe(expected.toISOString())
    expect(captured.messages).toHaveLength(expected > row.created_at ? 0 : 1)
    expect(f.queries[1]!.parameters).toContainEqual(expected)
    const checkpoint = f.queries[0]!
    expect(checkpoint.parameters).toEqual(expect.arrayContaining(['tenant', 'owner', 'background', 'session', 'transcript_summary', 'private']))
    for (const predicate of ['"checkpoint"."tenant_id" =', '"session"."tenant_id" =', '"checkpoint"."session_id" =', '"thread"."id" =', '"thread"."tenant_id" =', '"thread"."owner_user_id" =']) expect(checkpoint.sql).toContain(predicate)
    expect(checkpoint.sql).toContain('"checkpoint"."generation" desc')
  })
  it('never re-injects pre-marker filler in three follow-up captures; current short owner statement remains whole', async () => {
    const marker = new Date('2026-11-06T00:20:00Z')
    const content = 'Vertrag erledigt.'
    ports.snapshot.mockImplementation(async (_db, _scope, refs: string[]) => new Map(refs.map(ref => [ref,
      { content_hash: createHash('sha256').update(content).digest('hex') }])))
    for (let n = 1; n <= 3; n++) {
      const recent = { ...row, id: `recent-${n}`, created_at: new Date('2026-11-06T00:30:00Z'), content }
      const f = fixture([{ ...row, content: 'TEST FILLER LIST\n'.repeat(6000) }, { ...row, id: 'exact-marker', created_at: marker }, recent], false, marker)
      const captured = await captureProactiveOwnerMessages(f.db, scope, through)
      expect(captured.messages.map(message => message.source_ref)).toEqual([`chat_message:recent-${n}`])
      const wake = formatProactiveWakeText({ owner_messages: captured })
      expect(wake).not.toContain('TEST FILLER LIST')
      expect(wake).toContain(JSON.stringify(content))
      expect(wake.length).toBeLessThanOrEqual(55_000)
      await f.db.destroy()
    }
  })
  it('never imports another conversation into the bound B owner-message section', async () => {
    const f = fixture()
    await captureProactiveOwnerMessages(f.db, scope, through)
    expect(f.queries[1]!.sql).toContain('"thread"."id" =')
    expect(f.queries[1]!.parameters).toContain('background')
  })
  it.each([null, { content_hash: 'edited-body' }])('withholds revoked/changed bodies rather than pinning them under a new proof: %j', async proof => {
    ports.snapshot.mockResolvedValue(new Map([['chat_message:message', proof]]))
    const captured = await captureProactiveOwnerMessages(fixture().db, scope, through)
    expect(captured).toMatchObject({ status: 'unavailable', messages: [], source_proofs: [] })
    expect(formatProactiveWakeText({ owner_messages: captured })).toContain('not evidence that the owner said nothing')
  })
  it('distinguishes an unavailable read from an empty readable window', async () => {
    expect((await captureProactiveOwnerMessages(fixture([], true).db, scope, through)).status).toBe('unavailable')
    const empty = await captureProactiveOwnerMessages(fixture([]).db, scope, through)
    expect(empty.status).toBe('complete')
    expect(formatProactiveWakeText({ owner_messages: empty })).toContain('No readable owner messages in this post-marker / 24-hour window.')
    expect(formatProactiveWakeText({})).not.toContain('Owner messages since the later of')
  })
})
