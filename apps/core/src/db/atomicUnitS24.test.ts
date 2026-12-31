import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { KyselyAtomicUnitDurableMemoryLineageStore } from './repositories/atomicUnitLegacy'
import {
  readMemoryOwnerDecisionsPage,
  readPreviousMemoryTargetsPage,
} from './repositories/atomicUnitMemoryTargets'
import {
  readAtomicRepresentationBindingCas,
  lockAtomicRepresentationOwner,
} from './repositories/atomicUnitPrepared'
import { insertAtomicObjectLinks } from './repositories/atomicUnitObjectLinks'
import { readLearningUnitSubject } from './repositories/atomicUnitLookups'
import { readAtomicReadinessHistoryPage } from './repositories/atomicUnitReadiness'
import { readAtomicRepresentationsPage } from './repositories/atomicUnitRetrieval'
import { readEmailReferenceUnitsPage } from './repositories/atomicUnitEmailReferences'
import type { ChatMemoryPassSource } from '../services/chat/memory-pass/ChatMemoryPassTrigger'

vi.mock(
  '../services/atomic-units/AtomicUnitStore',
  async () => import('../services/atomic-units/AtomicUnitStoreDomain')
)

const pools = vi.hoisted(() => ({ tenant: vi.fn(), platform: vi.fn() }))
vi.mock('../config/database-runtime', () => ({ getDatabase: pools.tenant }))
vi.mock('../config/platform-admin-pool', () => ({ getPlatformAdminDatabase: pools.platform }))

const tenantA = '00000000-0000-4000-8000-000000000001'
const tenantB = '00000000-0000-4000-8000-000000000081'
const unitId = '10000000-0000-4000-8000-000000000001'

function recordingDatabase(execute: (query: CompiledQuery, index: number) => unknown[] = () => []) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: execute(query, statements.length - 1) }
      },
      streamQuery: async function* () {
        throw new Error('Not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  pools.tenant.mockReturnValue(db)
  return { db, statements }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('22.4 S24 tenant queries and continuation', () => {
  it.each([true, false])(
    'keeps the dense retrieval projection valid (admitted=%s)',
    async (admitted) => {
      const { db, statements } = recordingDatabase()
      await readAtomicRepresentationsPage(
        db,
        tenantA,
        admitted,
        sql`'[1,2]'::vector`,
        { provider: 'test', model: 'test', dimensions: 2 },
        sql``,
        undefined,
        17,
        sql<boolean>`true`
      )
      const query = statements[0]!
      expect(query.sql).toContain('WHERE embedding.tenant_id = $3::uuid')
      expect(query.parameters[2]).toBe(tenantA)
      expect(query.sql).toMatch(/from \(\s*SELECT/)
      expect(query.sql).toContain(') as "repository_rows"')
      expect(query.sql.includes('LEFT JOIN public.atomic_unit_head')).toBe(!admitted)
      expect(query.sql.includes('"head_exposure_state"')).toBe(!admitted)
      // Candidate overfetch stays inside the derived table; paging has its own lookahead.
      expect(query.parameters.slice(-2)).toEqual([17, 101])
      expect(query.sql).toContain('"sort_head_id" asc nulls last')
    }
  )

  it('keeps mailbox authorization and explicit tenant inside the paged reference query', async () => {
    const { db, statements } = recordingDatabase()
    await readEmailReferenceUnitsPage(
      db,
      tenantA,
      unitId,
      'oldest_first',
      sql`to_tsquery('test')`,
      { userId: unitId, accountIds: [unitId] },
      sql`em.tenant_id=${tenantA}::uuid`,
      sql`coalesce(em.sent_at,em.received_at)`
    )
    const query = statements[0]!
    expect(query.parameters[0]).toBe(tenantA)
    expect(query.sql).toContain('WHERE u.tenant_id=$1::uuid')
    expect(query.sql).toMatch(/from \(\s*WITH reference_units/)
    expect(query.sql).toContain('FROM public.email_message em')
    expect(query.sql).toContain('WHERE em.tenant_id = ')
    expect(query.parameters).toContain(unitId)
    expect(query.sql).not.toContain('SELECT u.*')
    expect(query.sql).toContain('"sort_at" asc nulls last, "unit_id" desc nulls last')
  })

  it('binds the same operation lookup to the supplied tenant and rejects missing tenant', async () => {
    const { db, statements } = recordingDatabase()
    const store = new KyselyAtomicUnitDurableMemoryLineageStore(db)
    await store.findByOperation(unitId, tenantA)
    await store.findByOperation(unitId, tenantB)
    expect(statements.map((q) => q.parameters)).toEqual([
      [tenantA, unitId],
      [tenantB, unitId],
    ])
    expect(statements[0]!.sql).toMatch(/WHERE tenant_id = \$1::uuid AND operation_id = \$2::uuid/)
    await expect(store.findByOperation(unitId, '')).rejects.toThrow('tenant ID')
    expect(statements).toHaveLength(2)
  })

  it('retains the caller transaction for the owner lock and subject lookup', async () => {
    const { db, statements } = recordingDatabase()
    await db.transaction().execute(async (trx) => {
      pools.tenant.mockImplementation(() => {
        throw new Error('must preserve transaction')
      })
      await readLearningUnitSubject(trx, tenantA, unitId)
      await lockAtomicRepresentationOwner(trx, tenantA, {
        id: unitId,
        unit_id: unitId,
        subject_ref: unitId,
        workspace_key: unitId,
        head_key: 'a'.repeat(64),
        head_version: '3',
        sensitivity: 'internal',
      })
    })
    expect(statements).toHaveLength(2)
    expect(statements.every((q) => q.parameters[0] === tenantA)).toBe(true)
    expect(statements[1]!.sql).toContain('for share')
    expect(pools.tenant).not.toHaveBeenCalled()
  })

  it('does not lose duplicate unit targets at a page boundary with distinct creation/head keys', async () => {
    const data = Array.from({ length: 101 }, (_, i) => ({
      unit_id: unitId,
      creation_id: `creation-${String(i).padStart(3, '0')}`,
      head_id: `head-${i}`,
      __sara_keyset_cursor: JSON.stringify([`creation-${String(i).padStart(3, '0')}`, `head-${i}`]),
    }))
    const { db, statements } = recordingDatabase((_q, i) => (i === 0 ? data : data.slice(100)))
    const actorId = '20000000-0000-4000-8000-000000000001'
    const threadId = '30000000-0000-4000-8000-000000000001'
    const messageId = '40000000-0000-4000-8000-000000000001'
    const source = {
      tenantId: tenantA,
      threadId,
      requestedByUserId: actorId,
    } as ChatMemoryPassSource
    const first = await readPreviousMemoryTargetsPage(db, source, messageId)
    expect(first.rows).toHaveLength(100)
    expect(first.next).toBeTruthy()
    const second = await readPreviousMemoryTargetsPage(db, source, messageId, first.next)
    expect(second.rows).toHaveLength(1)
    expect(second.next).toBeNull()
    expect(new Set([...first.rows, ...second.rows].map((row) => row.creation_id)).size).toBe(101)
    expect(statements[1]!.parameters).toContain('creation-099')
    expect(statements[1]!.parameters).toContain('head-99')
    const firstQuery = statements[0]!
    expect(firstQuery.sql).toContain('"authorized_turns" as materialized')
    expect(firstQuery.sql).toContain('"thread"."tenant_id" = "turn"."tenant_id"')
    expect(firstQuery.sql).toContain('"turn"."thread_id" = $2')
    expect(firstQuery.sql).toContain('"turn"."requested_by_user_id" = $3')
    expect(firstQuery.sql).toContain('"turn"."user_message_id" = $4')
    expect(firstQuery.sql).toContain('"thread"."owner_user_id" = $5')
    expect(firstQuery.sql).toContain('"thread"."is_archived" = $6')
    expect(firstQuery.parameters.slice(0, 6)).toEqual([
      tenantA,
      threadId,
      actorId,
      messageId,
      actorId,
      false,
    ])
    expect(firstQuery.sql).toContain(
      'from "authorized_turns" as "turn" cross join lateral'
    )
    expect(firstQuery.sql).toContain('"creation"."tenant_id" = "turn"."tenant_id"')
    expect(firstQuery.sql).toContain('"creation"."origin_turn_id" = "turn"."id"')
    expect(firstQuery.sql).toContain('offset 0) as "creation"')
    expect(statements[1]!.sql).toContain('as "memory_targets" where')
  })

  it('uses the unit workspace key while retaining the decision types and timestamp/id cursor', async () => {
    const decisions = ['user_retract', 'user_correct', 'user_relink']
    const createdAt = '2026-12-01 02:00:00.123456+00'
    const data = Array.from({ length: 101 }, (_, i) => {
      const id = `decision-${String(i).padStart(3, '0')}`
      return {
        id,
        unit_id: unitId,
        transition_type: decisions[i % decisions.length],
        created_at: new Date('2026-12-01T02:00:00.123Z'),
        __sara_keyset_cursor: JSON.stringify([createdAt, id]),
      }
    })
    const { db, statements } = recordingDatabase((_q, i) => (i === 0 ? data : data.slice(100)))
    const source = { tenantId: tenantA, requestedByUserId: unitId } as ChatMemoryPassSource

    const first = await readMemoryOwnerDecisionsPage(db, source)
    const second = await readMemoryOwnerDecisionsPage(db, source, first.next)
    expect(first.rows).toHaveLength(100)
    expect(first.next).toBeTruthy()
    expect(second.rows.map((row) => row.id)).toEqual(['decision-100'])
    expect(second.next).toBeNull()
    for (const statement of statements) {
      expect(statement.sql).toContain('"unit"."workspace_key" = "decision"."workspace_key"')
      expect(statement.sql).toContain('order by "created_at" desc nulls last, "id" asc nulls last')
      expect(statement.parameters).toEqual(expect.arrayContaining(decisions))
    }
    expect(statements[1]!.parameters).toEqual(
      expect.arrayContaining([createdAt, 'decision-099'])
    )
  })

  it('keeps readiness history ordered by both descending timestamp and id with continuation', async () => {
    const { db, statements } = recordingDatabase()
    await readAtomicReadinessHistoryPage(db, { tenantId: tenantA } as never, 'scope-hash')
    expect(statements[0]!.parameters.slice(0, 2)).toEqual([tenantA, 'scope-hash'])
    expect(statements[0]!.sql).toContain(
      'order by "recorded_at" desc nulls last, "id" desc nulls last'
    )
    expect(statements[0]!.parameters.at(-1)).toBe(101)
  })

  it('rejects cross-tenant link batches and incomplete CAS identity before SQL', () => {
    const { db, statements } = recordingDatabase()
    const link = {
      tenant_id: tenantB,
      workspace_key: unitId,
      unit_id: unitId,
      object_ref_id: unitId,
      participant_email_norm: null,
      role: 'about' as const,
      origin: 'merge' as const,
      operation_id: null,
    }
    expect(() => insertAtomicObjectLinks(db, tenantA, [link])).toThrow('one tenant')
    expect(() =>
      readAtomicRepresentationBindingCas(db, { id: unitId, tenant_id: tenantA })
    ).toThrow('ACTIVATION_IDENTITY_MISSING')
    expect(statements).toHaveLength(0)
  })
})
