import { describe, expect, it } from 'vitest'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Driver,
  type DatabaseConnection,
} from 'kysely'
import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { EMAIL_SEGMENTS_VERSION } from './EmailThreadSegmenter'
import { EmailSpeakerSearchRefreshService } from './EmailSpeakerSearchRefreshService'

const scope = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceAccountId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}
const ids = [1, 2, 3].map((index) => `dddddddd-dddd-4ddd-8ddd-${String(index).padStart(12, '0')}`)
const candidates = ids.map((id, index) => ({
  id,
  view_id: `eeeeeeee-eeee-4eee-8eee-${String(index + 1).padStart(12, '0')}`,
  source_hash: 'a'.repeat(64),
  view_hash: 'b'.repeat(64),
}))
function fixture(
  options: {
    marker?: boolean
    drift?: boolean
    signal?: AbortController
    abortAt?: 'select' | 'update'
    failUpdate?: boolean
  } = {}
) {
  const queries: CompiledQuery[] = [],
    events: string[] = [],
    settings: unknown[] = []
  let vectors = new Map(ids.map((id) => [id, 'before'])),
    before = new Map(vectors)
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery) {
      queries.push(query)
      let rows: unknown[] = []
      if (query.sql.includes('to_regprocedure')) rows = [{ available: options.marker !== false }]
      else if (query.sql.trimStart().startsWith('UPDATE public.email_message')) {
        const selected = JSON.parse(
          query.parameters.find(
            (value) => typeof value === 'string' && value.startsWith('[{')
          ) as string
        ) as typeof candidates
        const updated = options.drift ? selected.slice(0, -1) : selected
        for (const row of updated) vectors.set(row.id, 'refreshed')
        if (options.abortAt === 'update') options.signal!.abort()
        if (options.failUpdate) throw new Error('private SQL/backend details must not escape')
        rows = updated.map(({ id }) => ({ id }))
      } else if (query.sql.includes('AS view_id')) {
        const after = query.parameters.find(
          (value) => typeof value === 'string' && ids.includes(value)
        ) as string | undefined
        rows = candidates
          .filter((row) => !after || row.id > after)
          .slice(0, Number(query.parameters.at(-1)))
        if (options.abortAt === 'select') options.signal!.abort()
      }
      return { rows: rows as R[], numAffectedRows: BigInt(rows.length) }
    },
    async *streamQuery<R>(): AsyncIterableIterator<import('kysely').QueryResult<R>> {
      throw new Error('Not used')
    },
  }
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async (_connection, configuration) => {
      events.push('begin')
      settings.push(configuration)
      before = new Map(vectors)
    },
    commitTransaction: async () => {
      events.push('commit')
    },
    rollbackTransaction: async () => {
      events.push('rollback')
      vectors = new Map(before)
    },
    releaseConnection: async () => {},
    destroy: async () => {},
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return {
    db,
    service: new EmailSpeakerSearchRefreshService(db),
    queries,
    events,
    settings,
    vectors: () => vectors,
  }
}

describe('speaker-view search-vector owner refresh', () => {
  it('measures only exact-current admitted views in a read-only transaction with lossless keyset paging', async () => {
    const { db, service, queries, settings } = fixture({ marker: false })
    try {
      const first = await runWithDatabaseTenantContext(scope, () =>
        service.measureBatch(scope, { batchSize: 2 })
      )
      expect(first).toMatchObject({
        mode: 'measure',
        status: 'complete',
        selected_sources: 2,
        completed_sources: 2,
        refreshed_vectors: 0,
        persisted_sources: 0,
        unchanged_sources: 0,
        writes_performed: 0,
        next_cursor: ids[1],
        has_more: true,
      })
      expect(settings[0]).toMatchObject({
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      })
      expect(queries).toHaveLength(1)
      const selected = queries[0]
      expect(selected.parameters).toEqual(
        expect.arrayContaining([...Object.values(scope), EMAIL_SEGMENTS_VERSION])
      )
      expect(selected.parameters.at(-1)).toBe(3)
      expect(selected.sql).toContain(
        'stored.source_hash=encode(sha256(convert_to(jsonb_build_array('
      )
      expect(selected.sql).toContain('stored.source_account_id=em.source_account_id')
      expect(selected.sql).toContain('ORDER BY stored.observed_at DESC,stored.id DESC LIMIT 1')
      expect(selected.sql).toContain(
        "current_view.view_hash=encode(sha256(convert_to(current_view.view_text,'UTF8')),'hex')"
      )
      expect(selected.sql).toContain('blocked_thread.no_ai_usage')
      expect(selected.sql).toContain('deleted_mailbox.deleted_at IS NOT NULL')
      expect(selected.sql).not.toMatch(/COALESCE\s*\(\s*(?:current_view|stored)\.view_text/i)
      expect(queries.some((query) => /\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
      const tail = await service.measureBatch(scope, { after: first.next_cursor, batchSize: 2 })
      expect(tail).toMatchObject({
        selected_sources: 1,
        next_cursor: ids[2],
        has_more: false,
        writes_performed: 0,
      })
    } finally {
      await db.destroy()
    }
  })
  it('blocks apply before selecting or updating without the invoker migration marker', async () => {
    const { db, service, queries, events } = fixture({ marker: false })
    try {
      expect(await service.applyBatch(scope, { after: ids[0] })).toMatchObject({
        mode: 'apply',
        status: 'blocked',
        selected_sources: 0,
        completed_sources: 0,
        refreshed_vectors: 0,
        writes_performed: 0,
        next_cursor: ids[0],
        has_more: true,
        blocking_code: 'EMAIL_SPEAKER_SEARCH_REFRESH_MIGRATION_REQUIRED',
      })
      expect(queries).toHaveLength(1)
      expect(queries[0].sql).toContain(
        "to_regprocedure('public.email_message_refresh_search_vector_for_speaker_view_v1()')"
      )
      expect(events).toEqual(['begin', 'rollback'])
    } finally {
      await db.destroy()
    }
  })
  it('uses one vector-only update pinned to all selected source/view generations and advances only after commit', async () => {
    const { db, service, queries, events, vectors, settings } = fixture()
    try {
      expect(await service.applyBatch(scope, { batchSize: 2 })).toMatchObject({
        mode: 'apply',
        status: 'complete',
        selected_sources: 2,
        completed_sources: 2,
        refreshed_vectors: 2,
        writes_performed: 2,
        persisted_sources: 0,
        unchanged_sources: 0,
        next_cursor: ids[1],
        has_more: true,
      })
      const updates = queries.filter((query) =>
        query.sql.trimStart().startsWith('UPDATE public.email_message')
      )
      expect(updates).toHaveLength(1)
      expect(updates[0].sql).toContain('SET search_vector=em.search_vector')
      expect(updates[0].sql).toContain('current_view.id=selected.view_id')
      expect(updates[0].sql).toContain('current_view.view_hash=selected.view_hash')
      expect(updates[0].sql).toContain('=selected.source_hash')
      expect(updates[0].sql).toContain('blocked_thread.no_ai_usage')
      const assignments = updates[0].sql.split(' SET ')[1].split('FROM jsonb_to_recordset')[0]
      expect(assignments.trim()).toBe('search_vector=em.search_vector')
      expect(updates[0].parameters).toEqual(expect.arrayContaining(Object.values(scope)))
      expect(JSON.stringify(await service.measureBatch(scope))).not.toContain('view_hash')
      expect(vectors().get(ids[0])).toBe('refreshed')
      expect(vectors().get(ids[2])).toBe('before')
      expect(events.slice(0, 2)).toEqual(['begin', 'commit'])
      expect(settings[0]).toMatchObject({ isolationLevel: 'read committed' })
    } finally {
      await db.destroy()
    }
  })
  it.each(['count drift', 'database failure', 'interrupted update'] as const)(
    'rolls back the whole batch and cursor after %s',
    async (cause) => {
      const controller = new AbortController()
      const { db, service, events, vectors } = fixture({
        drift: cause === 'count drift',
        failUpdate: cause === 'database failure',
        signal: controller,
        abortAt: cause === 'interrupted update' ? 'update' : undefined,
      })
      try {
        const result = await service.applyBatch(scope, { after: ids[0], signal: controller.signal })
        expect(result).toMatchObject({
          status: 'blocked',
          selected_sources: 2,
          completed_sources: 0,
          writes_performed: 0,
          refreshed_vectors: 0,
          next_cursor: ids[0],
          has_more: true,
        })
        expect(result.blocking_code).toBe(
          cause === 'count drift'
            ? 'EMAIL_SPEAKER_SEARCH_REFRESH_SOURCE_CHANGED'
            : cause === 'interrupted update'
              ? 'EMAIL_SPEAKER_SEARCH_REFRESH_INTERRUPTED'
              : 'EMAIL_SPEAKER_SEARCH_REFRESH_SOURCE_FAILED'
        )
        expect(events).toEqual(['begin', 'rollback'])
        expect([...vectors().values()]).toEqual(['before', 'before', 'before'])
        expect(JSON.stringify(result)).not.toContain('private SQL')
      } finally {
        await db.destroy()
      }
    }
  )
  it('does not issue an update when interrupted after selection', async () => {
    const signal = new AbortController(),
      { db, service, queries, events } = fixture({ signal, abortAt: 'select' })
    try {
      expect(await service.applyBatch(scope, { signal: signal.signal })).toMatchObject({
        status: 'blocked',
        blocking_code: 'EMAIL_SPEAKER_SEARCH_REFRESH_INTERRUPTED',
        next_cursor: null,
        writes_performed: 0,
      })
      expect(queries.some((query) => query.sql.trimStart().startsWith('UPDATE'))).toBe(false)
      expect(events).toEqual(['begin', 'rollback'])
    } finally {
      await db.destroy()
    }
  })
  it('rejects invalid cursors and cross-actor scope without a query, and refuses caller-owned apply transactions', async () => {
    const { db, service, queries } = fixture()
    try {
      await expect(service.measureBatch(scope, { after: 'not-a-uuid' })).rejects.toThrow(
        'SCOPE_OR_CURSOR_INVALID'
      )
      await expect(
        runWithDatabaseTenantContext({ ...scope, userId: ids[0] }, () => service.applyBatch(scope))
      ).rejects.toThrow('SCOPE_DENIED')
      await expect(
        runWithDatabaseTenantContext({ ...scope, tenantId: ids[0] }, () =>
          service.measureBatch(scope)
        )
      ).rejects.toThrow('SCOPE_DENIED')
      expect(queries).toHaveLength(0)
      await db.transaction().execute(async (trx) => {
        await expect(new EmailSpeakerSearchRefreshService(trx).applyBatch(scope)).rejects.toThrow(
          'REQUIRES_OWN_TRANSACTION'
        )
      })
    } finally {
      await db.destroy()
    }
  })
})
