import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { YouTubeRepository } from './Repository'
import type { Scope } from '../contracts'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const OWNER_A = '00000000-0000-4000-8000-00000000000a'
const OWNER_B = '00000000-0000-4000-8000-00000000000b'
const BATCH_ID = '00000000-0000-4000-8000-000000000010'
const SOURCE_ID = '00000000-0000-4000-8000-000000000020'
const ORIGINAL_ASSET_ID = '00000000-0000-4000-8000-000000000030'
const TEXT_ASSET_ID = '00000000-0000-4000-8000-000000000031'
const ORIGINAL_VERSION_ID = '00000000-0000-4000-8000-000000000040'
const TEXT_VERSION_ID = '00000000-0000-4000-8000-000000000041'

function scope(userId: string): Scope {
  return { tenantId: TENANT_ID, userId, traceId: `trace-${userId}` }
}

function scopedDb() {
  const queries: CompiledQuery[] = []
  const updates: Array<{ owner: string | undefined; status: string }> = []
  const source = {
    id: SOURCE_ID,
    tenant_id: TENANT_ID,
    owner_user_id: OWNER_A,
    source_json: { schema: 'sara.youtube.source.v1', video_id: 'abcdefghijk', segments: [] },
    text_asset_id: TEXT_ASSET_ID,
    text_asset_version_id: TEXT_VERSION_ID,
    original_asset_id: ORIGINAL_ASSET_ID,
    original_asset_version_id: ORIGINAL_VERSION_ID,
    created_at: new Date('2026-10-11T00:00:00.000Z'),
  }
  const batch = {
    id: BATCH_ID,
    tenant_id: TENANT_ID,
    owner_user_id: OWNER_A,
    request_hash: 'hash',
    request_json: { urls: ['abcdefghijk'] },
    settings_json: {},
    workplanner_run_id: null,
    agent_session_run_id: null,
    status: 'queued',
    result_json: null,
    artifact_receipts: [],
    created_at: new Date('2026-10-11T00:00:00.000Z'),
    updated_at: new Date('2026-10-11T00:00:00.000Z'),
  }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const actor = query.parameters.find((value) => value === OWNER_A || value === OWNER_B)
      const normalizedSql = query.sql.toLowerCase()
      if (normalizedSql.includes('from "youtube_source_revision"'))
        return { rows: actor === OWNER_A ? [source] : [] }
      if (normalizedSql.includes('from "youtube_batch"'))
        return { rows: actor === OWNER_A ? [batch] : [] }
      if (normalizedSql.includes('from "assets"'))
        return { rows: [
          { id: ORIGINAL_ASSET_ID, owner_id: OWNER_A, no_ai_usage: false, deleted_at: null },
          { id: TEXT_ASSET_ID, owner_id: OWNER_A, no_ai_usage: false, deleted_at: null },
        ] }
      if (normalizedSql.includes('from "asset_versions"'))
        return { rows: [
          { id: ORIGINAL_VERSION_ID, asset_id: ORIGINAL_ASSET_ID, status: 'ready', deleted_at: null },
          { id: TEXT_VERSION_ID, asset_id: TEXT_ASSET_ID, status: 'ready', deleted_at: null },
        ] }
      if (normalizedSql.includes('from "workplanner_run"'))
        return { rows: actor === OWNER_A ? [{ id: 'run-a', requested_by: OWNER_A, cancel_requested_at: null }] : [] }
      if (normalizedSql.includes('from "workplanner_node"'))
        return { rows: [{ id: 'node-a', status: 'running', lease_owner: 'worker-a', lease_generation: '1' }] }
      if (normalizedSql.startsWith('update "youtube_batch"')) {
        const status = query.parameters.find((value) => value === 'complete' || value === 'cancelled')
        if (actor === OWNER_A && typeof status === 'string') updates.push({ owner: actor, status })
        return { rows: [], numUpdatedRows: actor === OWNER_A ? 1n : 0n }
      }
      return { rows: [] }
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () { throw new Error('Streaming is not used by this repository proof.') },
  }) as never
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { repository: new YouTubeRepository(db), queries, updates }
}

describe('YouTubeRepository owner scoping', () => {
  it('isolates same-tenant reads and writes by the acting owner', async () => {
    const { repository, queries, updates } = scopedDb()

    expect((await repository.getSource(scope(OWNER_A), SOURCE_ID)).owner_user_id).toBe(OWNER_A)
    await expect(repository.getSource(scope(OWNER_B), SOURCE_ID)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await repository.batch(scope(OWNER_A), BATCH_ID)).owner_user_id).toBe(OWNER_A)
    await expect(repository.batch(scope(OWNER_B), BATCH_ID)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const fence = { runId: 'run-a', nodeId: 'node-a', leaseOwner: 'worker-a', leaseGeneration: '1' }
    await expect(repository.fenced(scope(OWNER_B), fence, async () => 'unreachable')).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(repository.fenced(scope(OWNER_A), fence, async () => 'authorized')).resolves.toBe('authorized')

    await repository.patchBatch(scope(OWNER_B), BATCH_ID, { status: 'cancelled' })
    await repository.patchBatch(scope(OWNER_A), BATCH_ID, { status: 'complete' })

    const reads = queries.filter((query) =>
      query.sql.toLowerCase().includes('from "youtube_source_revision"') || query.sql.toLowerCase().includes('from "youtube_batch"'),
    )
    expect(reads).toHaveLength(4)
    expect(reads.every((query) => query.sql.toLowerCase().includes('"owner_user_id" ='))).toBe(true)
    const assetRead = queries.find((query) => query.sql.toLowerCase().includes('from "assets"'))
    expect(assetRead?.sql.toLowerCase()).toContain('"owner_id" =')
    const assetVersionRead = queries.find((query) => query.sql.toLowerCase().includes('from "asset_versions"'))
    expect(assetVersionRead?.sql.toLowerCase()).toContain('"asset_id" in')
    expect(assetVersionRead?.parameters).toEqual(
      expect.arrayContaining([ORIGINAL_ASSET_ID, TEXT_ASSET_ID])
    )
    const plannerRunReads = queries.filter((query) => query.sql.toLowerCase().includes('from "workplanner_run"'))
    expect(plannerRunReads).toHaveLength(2)
    expect(plannerRunReads.every((query) => query.sql.toLowerCase().includes('"requested_by" ='))).toBe(true)
    expect(queries.filter((query) => query.sql.toLowerCase().includes('from "workplanner_node"'))).toHaveLength(1)
    const writes = queries.filter((query) => query.sql.toLowerCase().startsWith('update "youtube_batch"'))
    expect(writes).toHaveLength(2)
    expect(writes.every((query) => query.sql.toLowerCase().includes('"owner_user_id" ='))).toBe(true)
    expect(updates).toEqual([{ owner: OWNER_A, status: 'complete' }])
  })
})
