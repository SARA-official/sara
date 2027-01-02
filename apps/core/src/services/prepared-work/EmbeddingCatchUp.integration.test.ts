import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { expect, it, vi } from 'vitest'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { catchUpEmbeddings } from './EmbeddingCatchUp'

const attempts = vi.hoisted(() => ({ entries: vi.fn(), sources: vi.fn(), ids: [] as string[] }))
vi.mock('../../ai-runtime/ModelRuntimeAccessor', () => ({
  modelRuntimeAccessor: { resolveEmbedding: async () => ({ provider: 'test', model: 'test' }) },
  isEmbeddingRuntimeMissing: () => false,
}))
vi.mock('./PreparedRetrievalPipelineService', () => ({
  PreparedRetrievalPipelineService: class {
    ensureRepresentations = attempts.entries
    ensureNext = attempts.sources
  },
  EMBEDDING_JOB_VERSION: 'test',
}))
vi.mock('../../db/operations/knowledgeSearchPreparation', () => ({
  readUnitsWithoutVector: async (_db: unknown, after: string | null) => after ? [] : ['unit'],
  readSourcesWithoutVector: async (_db: unknown, _member: unknown, _wanted: unknown, after: string | null) =>
    after ? { ids: [], next: null } : { ids: attempts.ids, next: 'end' },
  rememberVectorsRequested: async () => {},
}))
vi.mock('../../db/repositories/atomicUnitMemoryReceipts', () => ({
  readMemoryNeighborSourcesPage: async () => ({
    rows: attempts.ids.map(source_object_ref_id => ({ source_object_ref_id })), next: null,
  }),
}))

it('rechecks unavailable messages each pass and never attempts another member’s private message', async () => {
  const root = createTestDb()
  const member = { tenantId: randomUUID(), userId: randomUUID(), role: 'user', embeddingRuntime: null }
  const own = randomUUID()
  const other = randomUUID()
  attempts.ids = [own, other]
  try {
    await root.transaction().execute(async db => {
      await sql`CREATE TEMP TABLE object_ref (tenant_id uuid, id uuid, object_id uuid, object_type text,
        source_provider text, deleted_at timestamptz, no_ai_usage boolean) ON COMMIT DROP`.execute(db)
      await sql`CREATE TEMP TABLE chat_threads (tenant_id uuid, id uuid, owner_user_id uuid, visibility text, category text) ON COMMIT DROP`.execute(db)
      await sql`CREATE TEMP TABLE chat_messages (id uuid, thread_id uuid, role text, ai_context_enabled boolean,
        superseded_by_message_id uuid, deleted_at timestamptz) ON COMMIT DROP`.execute(db)
      await sql`CREATE TEMP TABLE user_roles (tenant_id uuid, user_id uuid, role text) ON COMMIT DROP`.execute(db)
      await sql`CREATE TEMP TABLE prepared_job (tenant_id uuid, lane text, job_version text, status text,
        run_after timestamptz, attempt int, metrics_json jsonb) ON COMMIT DROP`.execute(db)
      for (const id of attempts.ids) {
        const owner = id === own ? member.userId : randomUUID()
        await sql`INSERT INTO user_roles VALUES (${member.tenantId}, ${owner}, 'user')`.execute(db)
        await sql`INSERT INTO object_ref VALUES (${member.tenantId}, ${id}, ${id}, 'chat_message', 'sara-chat', null, false)`.execute(db)
        await sql`INSERT INTO chat_threads VALUES (${member.tenantId}, ${id}, ${owner}, 'private', ${id === own ? 'dev_control' : null})`.execute(db)
        await sql`INSERT INTO chat_messages VALUES (${id}, ${id}, 'user', true, null, null)`.execute(db)
      }
      const pass = () => catchUpEmbeddings(db, member, undefined, () => true)
      await pass()
      await pass()
      expect(attempts.entries).not.toHaveBeenCalled()
      expect(attempts.sources).not.toHaveBeenCalled()
      await sql`UPDATE chat_threads SET category = null WHERE id = ${own}`.execute(db)
      await pass()
      for (const attempt of [attempts.entries, attempts.sources]) {
        expect(attempt.mock.calls).toEqual([[{ tenantId: member.tenantId, objectRefId: own }]])
      }
    })
  } finally {
    await root.destroy()
  }
})
