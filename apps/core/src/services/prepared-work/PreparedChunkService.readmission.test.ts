import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { Database } from '../../config/database'

const arrival = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:5432/unit'
  return { ensure: vi.fn() }
})
const marking = vi.hoisted(() => ({ mark: vi.fn() }))

vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'owner', tenantRole: 'worker', isPlatformAdmin: false }),
  runWithDatabaseTenantContext: (_: unknown, run: () => unknown) => run(),
}))
vi.mock('../email-index/EmailVerdict', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../email-index/EmailVerdict')>()),
  markRetiredMailRetrievalForReadmission: marking.mark,
}))
vi.mock('./PreparedRetrievalPipelineService', () => ({ ensurePreparedRetrievalArrival: arrival.ensure }))
vi.mock('../ai-employees/canonical/runtime/emitRuntimeEvent', () => ({ emitRuntimeEvent: vi.fn() }))

import { readmitAdmittedMailChunks } from './PreparedChunkService'

const scope = { tenantId: 'tenant', userId: 'owner' }
const cutoff = new Date('2026-11-01T00:00:00Z')

function fixture(candidates: Array<{ id: string; revision: string }>) {
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const queries: string[] = []
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query: any) => {
    queries.push(query.sql)
    if (query.sql.includes('FROM public.email_index_classification verdict')) return { rows: candidates }
    throw new Error('Unexpected SQL')
  })
  return { db, queries }
}

describe('mail chunk readmission', () => {
  it('reads the admission through the shared rule and arrives once per retirement generation', async () => {
    marking.mark.mockReset()
    arrival.ensure.mockReset().mockResolvedValue({ outcome: 'queued', preparedJobId: 'job-1' })
    const { db, queries } = fixture([{ id: 'mail-1', revision: '1700000000' }])

    expect(await readmitAdmittedMailChunks(db as any, scope, cutoff, 500))
      .toEqual({ mails: 1, queued: 1, unchanged: 0 })

    const statement = queries[0]
    expect(statement).toContain('"verdict"."admission" IN')
    expect(statement).not.toContain('gate_state')
    expect(statement).not.toContain('thread_id')
    expect(statement).toContain("retired.owner_kind='source'")
    expect(statement).toContain('NOT retired.is_current')
    expect(statement).toContain('current_chunk.is_current')
    expect(statement).toContain('embedding.is_current')
    expect(marking.mark).toHaveBeenCalledWith(db, scope, 'mail-1', '1700000000')
    expect(arrival.ensure).toHaveBeenCalledWith({ ...scope, objectType: 'email_message', objectId: 'mail-1' })
    expect(arrival.ensure).toHaveBeenCalledTimes(1)
  })

  it('keeps a repeated run inert while the mail has current chunks again', async () => {
    marking.mark.mockReset()
    arrival.ensure.mockReset()
    const { db } = fixture([])

    expect(await readmitAdmittedMailChunks(db as any, scope, cutoff, 500))
      .toEqual({ mails: 0, queued: 0, unchanged: 0 })
    expect(marking.mark).not.toHaveBeenCalled()
    expect(arrival.ensure).not.toHaveBeenCalled()
  })

  it('keeps an already queued arrival unchanged instead of queueing a second one', async () => {
    marking.mark.mockReset()
    arrival.ensure.mockReset().mockResolvedValue({ outcome: 'unchanged', preparedJobId: 'job-1' })
    const { db } = fixture([{ id: 'mail-2', revision: '1700000001' }])

    expect(await readmitAdmittedMailChunks(db as any, scope, cutoff, 500))
      .toEqual({ mails: 1, queued: 0, unchanged: 1 })
    expect(arrival.ensure).toHaveBeenCalledTimes(1)
  })
})