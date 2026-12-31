import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { NoteReadAdapter, type NoteWorkspaceReadInput } from './NoteReadAdapter'
import { WorkspaceNoteReadGateway } from './WorkspaceNoteReadGateway'
import {
  workspaceReadSingleSchema,
  compileProviderSafeJsonSchema,
} from '../../ai-employees/canonical/tools/schemas'
import { toWorkspaceReadAdapterInput, WORKSPACE_READ_CONSUMED_FIELDS } from './workspaceReadRequest'

vi.mock('../../config/env', () => ({ env: {} }))
const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const NOTE = '20000000-0000-4000-8000-000000000001'
const input = (patch: Partial<NoteWorkspaceReadInput> = {}): NoteWorkspaceReadInput => ({
  domain: 'note',
  tenantId: TENANT,
  userId: USER,
  answerContract: 'fact',
  count: 1,
  readMode: 'search',
  query: 'Mira Example',
  ...patch,
})
const note = (id = NOTE) => ({
  id,
  title: 'Meeting',
  preview_text: null,
  word_count: 10,
  status: 'active',
  pinned: false,
  note_folder_id: null,
  owner_id: USER,
  created_at: new Date('2026-10-17T20:00:00Z'),
  updated_at: new Date('2026-10-17T20:00:00Z'),
  current_asset_id: '30000000-0000-4000-8000-000000000001',
  current_asset_version_id: '40000000-0000-4000-8000-000000000001',
  source_excerpt: 'Mira Example uses LedgerKit.',
  body_length: 28,
})

// Compiles the real PostgreSQL statements and scripts their results. This is not a database,
// SQL-execution/privacy integration proof, or proof of real transaction isolation/concurrency.
function scripted(rowsFor: (q: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: rowsFor(query) }
      },
      streamQuery: async function* () {
        throw new Error('unused')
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
  return { gateway: new WorkspaceNoteReadGateway(db), queries }
}
function searchFixture() {
  let revision = 'search-v1'
  const state = scripted((q) =>
    q.sql.includes('AS revision')
      ? [{ revision, matched: 2 }]
      : q.parameters.includes(0)
        ? [note(), note('20000000-0000-4000-8000-000000000002')]
        : [note('20000000-0000-4000-8000-000000000002')]
  )
  return {
    ...state,
    change: () => {
      revision = 'search-v2'
    },
  }
}

describe('note literal search/current source access', () => {
  it('checks the current asset for NoAI and deletion before both title-only counts and pages', async () => {
    const { gateway, queries } = scripted(q => q.sql.includes('AS matched') ? [{ matched: 0 }] : [])
    const result = await gateway.recency(input({ readMode: 'recency', query: undefined, filters: { title: 'Meeting' } }))
    expect(result).toMatchObject({ records: [], examined_count: 0 })
    expect(queries).toHaveLength(2)
    for (const { sql, parameters } of queries) {
      expect(parameters).toContain('Meeting')
      expect(sql).toContain('a.id = n.current_asset_id AND a.tenant_id = n.tenant_id')
      expect(sql).toContain("a.deleted_at IS NULL AND a.status <> 'deleted' AND a.no_ai_usage = FALSE")
      expect(sql).toContain('v.id = n.current_asset_version_id AND v.asset_id = a.id AND v.deleted_at IS NULL')
      expect(sql).not.toContain('asset_text')
    }
  })

  it('returns an unlinked saved fact and a note-bound full-content selector', async () => {
    const { gateway, queries } = searchFixture()
    const result = await new NoteReadAdapter(gateway).read(input())
    expect(result.records[0]).toMatchObject({
      source_excerpt: 'Mira Example uses LedgerKit.',
      source_excerpt_is_full_body: true,
      preview_text: null,
      full_text_read: { domain: 'note', read_mode: 'detail', record_ref: `note:${NOTE}` },
    })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.coverage.complete_for_request).toBe(false)
    expect(result.meta.continuation.token).toBeTruthy()
    expect(
      queries.every(
        (q) => !/contacts|note_links|atomic_units|\b(?:INSERT|UPDATE|DELETE)\s/i.test(q.sql)
      )
    ).toBe(true)
  })

  it('applies tenant/deletion/noAI/exact current-version ownership before title or body matching and paging', async () => {
    const { gateway, queries } = searchFixture()
    await gateway.search(
      input({
        query: '100%_literal',
        filters: {
          mine_only: true,
          pinned_only: true,
          status: 'archived',
          folder_ref: 'note_folder:50000000-0000-4000-8000-000000000001',
        },
      })
    )
    for (const q of queries) {
      expect(q.sql).toContain('n.tenant_id =')
      expect(q.sql).toContain('a.tenant_id = n.tenant_id')
      expect(q.sql).toContain('a.no_ai_usage = FALSE')
      expect(q.sql).toContain('a.deleted_at IS NULL')
      expect(q.sql).toContain("a.status <> 'deleted'")
      expect(q.sql).toContain('n.deleted_at IS NULL')
      expect(q.sql).toContain("n.status <> 'deleted'")
      expect(q.sql).toContain('v.id = n.current_asset_version_id')
      expect(q.sql).toContain('v.asset_id = a.id AND v.deleted_at IS NULL')
      expect(q.sql).toContain("t.text_plain <> ''")
      expect(q.sql).toContain('n.owner_id =')
      expect(q.sql).toContain('n.note_folder_id =')
      expect(q.parameters).toContain(TENANT)
      expect(q.parameters).toContain(USER)
      expect(q.parameters).toContain('archived')
      expect(q.parameters).toContain('100%_literal')
      expect(q.sql).not.toMatch(/ILIKE/i)
    }
    const page = queries.find((q) => q.sql.includes('AS source_excerpt'))!
    expect(page.sql.indexOf('a.no_ai_usage')).toBeLessThan(page.sql.indexOf('ORDER BY'))
    expect(page.sql).toContain('CASE WHEN char_length(t.text_plain) <= 500 THEN 1')
  })

  it('continues the complete matching population without claiming semantic absence', async () => {
    const { gateway, queries } = searchFixture()
    const first = await gateway.search(input())
    const last = await gateway.search(input({ cursor: first.continuation!.token! }))
    expect(first.has_more).toBe(true)
    expect(last.records[0].ref).toContain('000000000002')
    expect(last.has_more).toBe(false)
    expect(last.continuation).toEqual({ supported: true, token: null })
    expect(last.negative_claims_allowed).toBe(false)
    expect(last.limitations.join(' ')).toContain('readable literal matches')
    expect(queries.filter((q) => q.sql.includes('AS source_excerpt')).at(-1)!.parameters).toContain(
      1
    )
  })

  it('does not license negative conclusions for an empty literal result', async () => {
    const { gateway } = scripted((q) =>
      q.sql.includes('AS revision') ? [{ revision: 'empty', matched: 0 }] : []
    )
    const result = await new NoteReadAdapter(gateway).read(input())
    expect(result.records).toEqual([])
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.coverage.complete_for_request).toBe(false)
  })

  it.each(['query', 'actor', 'tenant', 'filters', 'count', 'revision'] as const)(
    'refuses a cursor replay after changing %s',
    async (kind) => {
      const fixture = searchFixture()
      const first = await fixture.gateway.search(input())
      const patch: Partial<NoteWorkspaceReadInput> = { cursor: first.continuation!.token! }
      if (kind === 'query') patch.query = 'different'
      if (kind === 'actor') patch.userId = '10000000-0000-4000-8000-000000000002'
      if (kind === 'tenant') patch.tenantId = '00000000-0000-4000-8000-000000000002'
      if (kind === 'filters') patch.filters = { mine_only: true }
      if (kind === 'count') patch.count = 2
      if (kind === 'revision') fixture.change()
      await expect(fixture.gateway.search(input(patch))).rejects.toMatchObject({
        code: 'stale_cursor',
      })
    }
  )
})

describe('note-bound complete detail access', () => {
  function detailFixture(text: string) {
    let revision = 'body-v1'
    let deleted = false
    let readable = true
    const state = scripted((q) => {
      if (q.sql.includes('AS revision'))
        return deleted
          ? []
          : [{ ...note(), body_length: readable ? Array.from(text).length : null, revision }]
      const start = q.parameters.find((p) => typeof p === 'number') as number
      return readable && !deleted
        ? [
            {
              text: Array.from(text)
                .slice(start - 1, start - 1 + 2000)
                .join(''),
            },
          ]
        : []
    })
    return {
      ...state,
      mutate: (kind: string) => {
        revision = 'body-v2'
        if (kind === 'delete') deleted = true
        if (kind === 'noAI') readable = false
      },
    }
  }
  const detail = (cursor?: string): NoteWorkspaceReadInput =>
    input({ readMode: 'detail', query: undefined, recordRef: `note:${NOTE}`, cursor })

  it('returns every code point across body pages without ellipsis, overlap or gaps', async () => {
    const text = '😀'.repeat(1999) + 'a🦉' + 'b'.repeat(2100)
    const { gateway, queries } = detailFixture(text)
    const fragments: string[] = []
    let cursor: string | undefined
    do {
      const page = await gateway.detail(detail(cursor))
      fragments.push(String(page.records[0].body_text))
      if (cursor) expect(page.negative_claims_allowed).toBe(false)
      cursor = page.continuation!.token ?? undefined
    } while (cursor)
    expect(fragments).toHaveLength(3)
    expect(fragments.join('')).toBe(text)
    expect(queries.filter(q => q.sql.includes(' AS text')).every(q =>
      /FROM \$\d+::integer FOR \$\d+::integer/.test(q.sql))).toBe(true)
    expect(Array.from(fragments[0])).toHaveLength(2000)
    for (const q of queries) {
      expect(q.sql).toContain('n.deleted_at IS NULL')
      expect(q.sql).toContain('a.no_ai_usage = FALSE')
      expect(q.sql).toContain('v.id = n.current_asset_version_id')
      expect(q.sql).toContain('v.asset_id = a.id AND v.deleted_at IS NULL')
    }
  })

  it.each(['edit', 'version', 'delete', 'noAI'])(
    'refuses a continued body after %s',
    async (kind) => {
      const fixture = detailFixture('x'.repeat(2100))
      const first = await fixture.gateway.detail(detail())
      fixture.mutate(kind)
      await expect(
        fixture.gateway.detail(detail(first.continuation!.token!))
      ).rejects.toMatchObject({ code: 'stale_cursor' })
    }
  )

  it('returns unavailable body metadata without a content claim or cursor', async () => {
    const fixture = detailFixture('secret')
    fixture.mutate('noAI')
    const result = await new NoteReadAdapter(fixture.gateway).read(detail())
    expect(result.records[0]).toMatchObject({ body_available: false, body_text: null })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.continuation.token).toBeNull()
  })
})

describe('note search native model contract and round trip', () => {
  it('exposes search/query/note_cursor with their note meaning after provider projection', () => {
    const projected = compileProviderSafeJsonSchema(workspaceReadSingleSchema)
    const properties = projected.properties as Record<string, Record<string, unknown>>
    expect(properties.read_mode.enum).toContain('search')
    expect(properties.read_mode.description).toContain('NOTES:')
    expect(properties.read_mode.description).toContain('note_cursor')
    expect(properties.query.description).toContain('NOTES:')
    expect(properties.query.description).toContain('literal')
    expect(properties.note_cursor.description).toContain('search/detail')
  })

  it('carries every new note selector to the actual adapter without contact prerequisite', () => {
    const workspace = workspaceReadSingleSchema.parse({
      domain: 'note',
      answer_contract: 'fact',
      read_mode: 'search',
      query: 'Mira Example',
      note_cursor: 'exact-returned-token',
      count: 5,
      note_filters: { status: 'all', mine_only: true },
      question: 'What did I tell you about Mira?',
    })
    const actual = toWorkspaceReadAdapterInput({ workspace, tenantId: TENANT, userId: USER })
    expect(actual).toMatchObject({
      domain: 'note',
      readMode: 'search',
      query: 'Mira Example',
      cursor: 'exact-returned-token',
      count: 5,
      filters: { status: 'all', mine_only: true },
    })
    expect(WORKSPACE_READ_CONSUMED_FIELDS.note).toEqual(
      expect.arrayContaining(['query', 'note_cursor'])
    )
    expect(
      workspaceReadSingleSchema.safeParse({ ...workspace, name: 'Mira Example' }).success
    ).toBe(false)
  })

  it('rejects empty search and selectors supplied to the wrong note mode', async () => {
    const { gateway } = searchFixture()
    const adapter = new NoteReadAdapter(gateway)
    await expect(adapter.read(input({ query: ' ' }))).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(adapter.read(input({ readMode: 'recency' }))).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(
      adapter.read(input({ readMode: 'detail', recordRef: `note:${NOTE}` }))
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })
})
