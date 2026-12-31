import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { Database } from '../../config/database'

const scope = { tenantId: 'tenant', userId: 'owner' }
const state = vi.hoisted(() => ({
  revision: 'allowed',
  actor: { tenantId: 'tenant', userId: 'owner', tenantRole: 'user', isPlatformAdmin: false },
  enqueue: vi.fn(),
}))
vi.mock('./TodayPreparation', () => ({ isTodayPrepared: async () => true }))
vi.mock('../today/TodayBriefComposer', () => ({
  TodayBriefComposer: class {
    async readAuthorityRevision(requested: typeof scope) {
      if (requested.tenantId !== state.actor.tenantId || requested.userId !== state.actor.userId)
        throw new Error('TODAY_USER_CONTEXT_REQUIRED')
      return state.revision
    }
  },
}))
vi.mock('../../queues', () => ({
  getHeartbeatDispatchQueue: () => ({ add: state.enqueue }),
}))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => state.actor,
  runWithDatabaseTenantContext: (_actor: unknown, run: () => unknown) => run(),
}))
vi.mock('../../config/database-connection-scope', () => ({
  withoutDatabaseConnectionScope: (run: () => unknown) => run(),
  withIdleDatabaseConnectionsReleased: (run: () => unknown) => run(),
}))
import { readLazyStartLearnings } from './LazyStartLearnings'

function row(stamp = new Date()) {
  return {
    id: 'saved', tenant_id: 'tenant', user_id: 'owner', section: 'start_learnings',
    as_of: stamp, state: 'ready', stale_since: null,
    payload: { snapshot: { items: [{ id: 'learning' }], source_status: { feed: { status: 'ready' } } } },
  }
}
function fixture(initial: ReturnType<typeof row> | undefined, afterRead?: () => void) {
  let saved = initial
  const queries: string[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: { sql: string }) => {
      queries.push(query.sql)
      if (query.sql.startsWith('select')) afterRead?.()
      return { rows: query.sql.startsWith('select') && saved ? [structuredClone(saved)] : [] }
    },
    streamQuery: async function* () {},
  }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, publish: () => { saved = row() } }
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
beforeEach(() => {
  state.revision = 'allowed'
  state.actor = { ...scope, tenantRole: 'user', isPlatformAdmin: false }
  state.enqueue.mockReset().mockResolvedValue({})
})

describe('demand-built legacy learnings', () => {
  it('serves a current stored snapshot without invoking its builder and isolates returned objects', async () => {
    const f = fixture(row())
    try {
      const first = await readLazyStartLearnings(f.db, scope)
      const mutableSnapshot = first!.payload!.snapshot as { items: unknown[] }
      mutableSnapshot.items.length = 0
      const second = await readLazyStartLearnings(f.db, scope)
      expect(second!.payload!.snapshot.items).toEqual([{ id: 'learning' }])
      expect(state.enqueue).not.toHaveBeenCalled()
      expect(f.queries).toHaveLength(1)
    } finally { await f.db.destroy() }
  })

  it('shares a missing-snapshot background build while preserving the pending response', async () => {
    const clock = vi.spyOn(Date, 'now'), f = fixture(undefined)
    try {
      const one = readLazyStartLearnings(f.db, scope)
      const two = readLazyStartLearnings(f.db, scope)
      expect(await one).toBeUndefined()
      expect(await two).toBeUndefined()
      expect(state.enqueue).toHaveBeenCalledTimes(1)
      expect(state.enqueue).toHaveBeenCalledWith('lagebild.build', expect.objectContaining({
        lagebild: { ...scope, section: 'start_learnings', onDemand: true },
      }), expect.objectContaining({ deduplication: { id: 'lagebild-lazy-tenant-owner-start_learnings' } }))
      expect(f.queries.some(query => query.startsWith('insert'))).toBe(true)
      f.publish()
      await flush()
      clock.mockReturnValue(Date.now() + 15_001)
      await readLazyStartLearnings(f.db, scope)
      await flush()
      expect((await readLazyStartLearnings(f.db, scope))?.payload?.snapshot.items)
        .toEqual([{ id: 'learning' }])
    } finally { clock.mockRestore(); await f.db.destroy() }
  })

  it('returns an old snapshot immediately while only one refresh builds, then observes its publication', async () => {
    const clock = vi.spyOn(Date, 'now'), old = new Date(Date.now() - 16 * 60_000)
    const f = fixture(row(old))
    try {
      expect((await readLazyStartLearnings(f.db, scope))?.as_of).toEqual(old)
      await readLazyStartLearnings(f.db, scope)
      expect(state.enqueue).toHaveBeenCalledTimes(1)
      f.publish()
      await flush()
      clock.mockReturnValue(Date.now() + 15_001)
      await readLazyStartLearnings(f.db, scope)
      await flush()
      expect((await readLazyStartLearnings(f.db, scope))?.as_of?.getTime()).toBeGreaterThan(old.getTime())
    } finally { clock.mockRestore(); await f.db.destroy() }
  })

  it('refuses a cold stored result after its authority revision changes during the read', async () => {
    const f = fixture(row(), () => { state.revision = 'revoked' })
    try {
      await expect(readLazyStartLearnings(f.db, scope))
        .rejects.toMatchObject({ code: 'TODAY_AUTHORITY_CHANGED' })
      expect(state.enqueue).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it('rejects a mismatched actor before any saved read or build', async () => {
    const f = fixture(row())
    try {
      await expect(readLazyStartLearnings(f.db, { ...scope, userId: 'other' }))
        .rejects.toThrow('TODAY_USER_CONTEXT_REQUIRED')
      expect(f.queries).toHaveLength(0)
      expect(state.enqueue).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })
})
