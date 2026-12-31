import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { captureProactiveSourceInformation, snapshotProactiveSourceDisclosure } from './ProactiveDelta'
import { formatProactiveWakeText } from './ProactiveWakeText'

const state = vi.hoisted(() => ({ allowed: true }))
vi.mock('./TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh({ requestedTenantId }: { requestedTenantId: string }) {
    return { tenantId: requestedTenantId, tenantRole: 'user', memberships: state.allowed ? [{ tenant_id: requestedTenantId }] : [] }
  }
} }))
vi.mock('./outbound/drafts/OutboundDraftDecisionContext', () => ({
  readDraftDecisionContexts: async (_db: unknown, _scope: unknown, ids: string[]) =>
    new Map(ids.map((id, i) => [id, { origin: i === 0 ? 'mail_routine' : 'chat' }])),
}))
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary', () => ({
  readSummaryHash: (value: unknown) => JSON.stringify(value),
  snapshotReadSummarySourceBatch: async () => new Map(),
  snapshotReadSummarySource: async () => null,
}))
const id = '00000000-0000-4000-8000-000000000001'
const row = { id, subject: 'TEST 9.7', to_addrs: [{ email: 'sara.test_user+test974@gmail.com' }], cc_addrs: [], bcc_addrs: [], created_at: new Date('2026-11-16T20:00:00Z') }
function database(fail = false) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (fail) throw new Error('unavailable')
    return { rows: [row, { ...row, id: '00000000-0000-4000-8000-000000000002' }] }
  }, streamQuery: async function* () {} }) as never
  const db = new Kysely<any>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}
const capture = (db: Kysely<any>) => captureProactiveSourceInformation(db, 'tenant', 'owner',
  { thread_id: 'thread', session_id: 'session', delta_sources: {} } as never,
  { retry_of: 'wake', deltas: [], capture_anchor: null, activity_cursor: { at: '', id: '' } })

describe('9.7 S4 open mail-routine draft directory', () => {
  it('captures exact routine references on retry, scoped to owner/tenant/open state, with disclosure proofs', async () => {
    const { db, queries } = database()
    const result = await capture(db)
    expect(result.information?.mail_routine_drafts?.map(draft => draft.source_ref)).toEqual([`outbound_draft:${id}`])
    expect(result.source_proofs).toHaveLength(1)
    for (const query of queries) {
      expect(query.sql).toContain('"tenant_id" = $1')
      expect(query.sql).toContain('"user_id" = $2')
      expect(query.sql).toContain('"state" = $3')
      expect(query.parameters.slice(0, 3)).toEqual(['tenant', 'owner', 'draft'])
      expect(query.sql).not.toContain('limit')
    }
  })
  it('does not disclose draft metadata after membership withdrawal', async () => {
    state.allowed = false
    try {
      const { db, queries } = database()
      const result = await snapshotProactiveSourceDisclosure(db, { tenantId: 'tenant', userId: 'owner', threadId: 'thread', sessionId: 'session' }, [`outbound_draft:${id}`])
      expect(result.get(`outbound_draft:${id}`)).toBeNull()
      expect(queries).toHaveLength(0)
    } finally { state.allowed = true }
  })
  it('reports an unavailable read without claiming a complete empty list', async () => {
    const result = await capture(database(true).db)
    expect(result.deltas).toContainEqual(expect.objectContaining({ source: 'mail_routine_drafts', status: 'unavailable', total: null }))
    expect(formatProactiveWakeText(result)).not.toContain('complete list: 0')
  })
  it('preserves every reference and metadata beyond the ordinary wake excerpt budget', () => {
    const drafts = Array.from({ length: 300 }, (_, i) => ({ source_ref: `outbound_draft:${i}`, source_refs: [`outbound_draft:${i}`],
      observed_at: row.created_at.toISOString(), created_at: row.created_at.toISOString(), subject: `TEST 9.7 ${i} ${'x'.repeat(200)}`, recipients: row.to_addrs }))
    const rendered = formatProactiveWakeText({ information: { mail: [], tasks: [], knowledge: [], chats: [], mail_routine_drafts: drafts } })
    expect(rendered.length).toBeGreaterThan(55_000)
    expect(rendered).toContain('complete list: 300')
    for (const draft of drafts) {
      expect(rendered).toContain(`${draft.source_ref};`)
      expect(rendered).toContain(JSON.stringify(draft.subject))
    }
    expect(rendered).toContain('sara.test_user+test974@gmail.com')
    expect(rendered).toContain(row.created_at.toISOString())

  })
})
