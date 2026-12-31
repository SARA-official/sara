import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { classifyDatabaseQuery } from '../../config/database-query-access'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'
import { DocumentReadAdapter, type DocumentWorkspaceReadInput } from './DocumentReadAdapter'

/**
 * #1294, workspace_read document: a document ingested from an email attachment is read only by the
 * member whose active mailbox received it. The scope sits in the shared scope predicate, so the
 * page, the bounded match count and the non-ready disclosure all cover the same population --
 * another member's attachment is neither listed nor counted. The two-pole proof against real rows
 * is in `routes/assets-mailbox-scope.integration.test.ts`.
 */

const TENANT = '00000000-0000-4000-8000-0000000000b1'
const USER = '00000000-0000-4000-8000-0000000000b2'
const ASSET = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_ASSET = '22222222-2222-4222-8222-222222222222'

function scriptedDb(rowsFor: (sql: string, parameters: readonly unknown[]) => unknown[]) {
  const queries: CompiledQuery[] = []
  const queryAccess = new Map<CompiledQuery, ReturnType<typeof classifyDatabaseQuery>>()
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        queryAccess.set(query, classifyDatabaseQuery(query))
        return { rows: rowsFor(query.sql, query.parameters) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by this gateway')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, queryAccess }
}

function assetRow(id: string) {
  return {
    id,
    title: 'Term sheet',
    description: null,
    original_filename: 'term-sheet.pdf',
    mime: 'application/pdf',
    size_bytes: 120,
    status: 'ready',
    owner_id: USER,
    created_at: new Date('2026-09-25T10:00:00.000Z'),
    updated_at: new Date('2026-09-25T10:00:00.000Z'),
  }
}

const isMailboxLookup = (sql: string) => sql.includes('FROM public.integration_account ia')
const selectsFlag = (sql: string) => sql.includes('AS is_mail_attachment')
const isAssetStatement = (sql: string) => sql.includes('FROM public.assets a')
const carriesOwnerScope = (query: CompiledQuery) =>
  query.sql.includes('public.email_attachment') && query.parameters.includes(USER)

describe('WorkspaceDocumentReadGateway — translated data.query selection', () => {
  const mimeTypes = ['application/pdf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']
  function request(overrides: Partial<DocumentWorkspaceReadInput> = {}): DocumentWorkspaceReadInput {
    return { domain: 'document', tenantId: TENANT, userId: USER, answerContract: 'list',
      readMode: 'enumeration', count: 2, filters: { status: 'all' },
      dataQuery: { mimeTypes, createdAt: [
        { comparison: 'gte', value: '2026-10-14T22:00:00.000Z' },
        { comparison: 'lt', value: '2026-10-26T23:00:00.000Z' },
      ], text: 'ASMÖ', direction: 'desc' }, ...overrides }
  }
  const isPage = (sql: string) => sql.includes('SELECT a.id, a.title,')

  it('checks private chat sources in both the page and the count of missing texts', async () => {
    const { db, queries } = scriptedDb(sql => sql.includes('AS files') ? [{ files: 0 }] : [])
    try {
      await new WorkspaceDocumentReadGateway(db).enumeration(request())
      const page = queries.find(query => isPage(query.sql))!
      const count = queries.find(query => query.sql.includes('AS files'))!
      for (const query of [page, count]) {
        expect(query.sql).toContain('chat_message_attachments')
        expect(query.sql).toContain('chat_upload_draft')
        expect(query.sql).toContain('owner_user_id')
        expect(query.parameters).toContain(USER)
      }
    } finally { await db.destroy() }
  })

  it('returns the hits at once, and files without readable text as a number with a way on', async () => {
    const ready = { ...assetRow(ASSET), extracted_text_available: true, content: 'not returned' }
    const { db, queries } = scriptedDb(sql => sql.includes('AS files') ? [{ files: 7 }] : isPage(sql) ? [ready] : [])
    try {
      const result = await new WorkspaceDocumentReadGateway(db).enumeration(request())
      expect(result.records).toHaveLength(1)
      expect(result.records[0]).toMatchObject({ ref: `asset:${ASSET}`, data_query_match: 'match' })
      for (const field of ['content', 'description', 'copies']) expect(result.records[0]).not.toHaveProperty(field)
      expect(result).toMatchObject({ has_more: true, examined_count: 1, negative_claims_allowed: false })
      expect(result.continuation.token).toBeTruthy()
      expect(result.limitations.join(' ')).toContain('7 files have no readable text.')
      const page = queries.find(query => isPage(query.sql))!
      expect(page.parameters).toContainEqual(mimeTypes)
      for (const value of ['ASMÖ', '2026-10-14T22:00:00.000Z', '2026-10-26T23:00:00.000Z']) expect(page.parameters).toContain(value)
      for (const part of ['candidate_ids AS MATERIALIZED', 'lower(a.mime) = ANY(', "COALESCE(text.text_plain, '') <> ''", 'version.version_number = a.current_version',
        'version.deleted_at IS NULL', 'a.no_ai_usage = FALSE', 'a.deleted_at IS NULL']) expect(page.sql).toContain(part)
      expect(page.sql).not.toContain('AS content')
      expect(page.sql).not.toContain('AS parent_mails')
      // The number covers only files this reader may see.
      const counted = queries.find(query => query.sql.includes('AS files'))!
      expect(carriesOwnerScope(page) && carriesOwnerScope(counted)).toBe(true)
      expect(counted.sql).toContain('a.no_ai_usage = FALSE')
    } finally { await db.destroy() }
  })

  it('keeps the hits when the files without text cannot be counted in time', async () => {
    const { db } = scriptedDb(sql => { if (sql.includes('AS files')) throw new Error('canceling statement due to statement timeout')
      return isPage(sql) ? [{ ...assetRow(ASSET), extracted_text_available: true }] : [] })
    try {
      const result = await new WorkspaceDocumentReadGateway(db).enumeration(request())
      expect(result.records.map(record => record.ref)).toEqual([`asset:${ASSET}`])
      expect(result.has_more).toBe(true)
      expect(result.limitations.join(' ')).toContain('There may be files that have no readable text, not counted.')
    } finally { await db.destroy() }
  })

  it('continues ascending creation-time/id keysets without repeating a record', async () => {
    const first = { ...assetRow(ASSET), extracted_text_available: true }
    const second = { ...assetRow(WORKSPACE_ASSET), extracted_text_available: true }
    const { db, queries } = scriptedDb(sql => sql.includes('AS files') ? [{ files: 0 }]
      : isPage(sql) ? sql.includes('(a.created_at, a.id) >') ? [second] : [first, second] : [])
    try {
      const gateway = new WorkspaceDocumentReadGateway(db)
      const input = request({ count: 1, dataQuery: { text: 'ASMÖ', direction: 'asc' } })
      const page1 = await gateway.enumeration(input)
      const page2 = await gateway.enumeration({ ...input, cursor: page1.continuation.token! })
      expect(page1.has_more).toBe(true)
      expect(page2.has_more).toBe(false)
      expect([...page1.records, ...page2.records].map(record => record.ref)).toEqual([`asset:${ASSET}`, `asset:${WORKSPACE_ASSET}`])
      expect(queries.filter(query => isPage(query.sql)).every(query => query.sql.includes('ORDER BY a.created_at ASC, a.id ASC'))).toBe(true)
      const continuation = queries.find(query => isPage(query.sql) && query.sql.includes('(a.created_at, a.id) >'))!
      expect(continuation.parameters).toContain(ASSET)
    } finally { await db.destroy() }
  })

  it('rejects changed predicates, direction or page size on an existing query cursor', async () => {
    const row = { ...assetRow(ASSET), extracted_text_available: true }
    const { db } = scriptedDb(sql => sql.includes('AS matched') ? [{ matched: 2, non_ready: 0 }]
      : isPage(sql) ? [row, { ...row, id: WORKSPACE_ASSET }] : [])
    try {
      const gateway = new WorkspaceDocumentReadGateway(db)
      const input = request({ count: 1 })
      const first = await gateway.enumeration(input)
      const changes: Partial<DocumentWorkspaceReadInput>[] = [
        { count: 2 },
        { dataQuery: { ...input.dataQuery!, text: 'another literal' } },
        { dataQuery: { ...input.dataQuery!, direction: 'asc' } },
        { dataQuery: { ...input.dataQuery!, mimeTypes: ['application/pdf'] } },
        { dataQuery: { ...input.dataQuery!, createdAt: [{ comparison: 'gte', value: '2026-10-15T00:00:00.000Z' }] } },
      ]
      for (const change of changes) await expect(gateway.enumeration({ ...input, ...change, cursor: first.continuation.token! }))
        .rejects.toMatchObject({ code: 'stale_cursor' })
    } finally { await db.destroy() }
  })

  it('does not claim a content gap for a metadata-only query without a text predicate', async () => {
    const row = { ...assetRow(ASSET), extracted_text_available: false }
    const { db } = scriptedDb(sql => sql.includes('AS matched') ? [{ ids: [ASSET], matched: 1, non_ready: 0 }]
      : isPage(sql) ? [row] : [])
    try {
      const result = await new WorkspaceDocumentReadGateway(db).enumeration(request({ dataQuery: { mimeTypes, direction: 'desc' } }))
      expect(result.records[0]).toMatchObject({ data_query_match: 'match', extracted_text_available: false })
      expect(result.records[0]).not.toHaveProperty('data_query_gap_reason')
    } finally { await db.destroy() }
  })
})

describe('WorkspaceDocumentReadGateway — mail attachment owner scope', () => {
  it('filename inventory preserves full private citation metadata, complete continuation and ordinary recovery', async () => {
    const version = '33333333-3333-4333-8333-333333333333'
    const mail = { ref: 'email_message:44444444-4444-4444-8444-444444444444', subject: 'Unshortened subject',
      sent_at: '2026-10-18T08:00:00Z', received_at: '2026-10-18T08:01:00Z',
      from: { name: 'Sender', email: 'sender@example.invalid' }, sent_at_local: '2026-10-18 10:00 (Europe/Vienna)' }
    const row = { ...assetRow(ASSET), asset_version_id: version, is_mail_attachment: true, parent_mails: [mail] }
    const { db, queries } = scriptedDb(sql => isMailboxLookup(sql) ? [{ id: 'active-mailbox' }]
      : isAssetStatement(sql) ? [row, { ...row, id: WORKSPACE_ASSET }] : [])
    try {
      const gateway = new WorkspaceDocumentReadGateway(db)
      const input = { domain: 'document' as const, tenantId: TENANT, userId: USER, answerContract: 'list' as const,
        readMode: 'enumeration' as const, projection: 'filename_inventory' as const, count: 1 }
      const result = await gateway.enumeration(input)
      expect(result.records[0]).toMatchObject({ ref: `asset:${ASSET}`, original_filename: row.original_filename,
        asset_id: ASSET, asset_version_id: version, visibility: { scope: 'private_mail_attachment', shareable: false }, parent_mails: [mail] })
      expect(result.records[0]).not.toHaveProperty('copies')
      expect(result.records[0]).not.toHaveProperty('title')
      expect(result.source_refs).toEqual([`asset:${ASSET}`, mail.ref])
      expect(result.has_more).toBe(true)
      expect(result.continuation.token).toBeTruthy()
      expect(result.limitations.join(' ')).toContain('ordinary enumeration without document_projection retains copy metadata')
      expect(queries.some(q => q.sql.includes('WITH originals AS MATERIALIZED'))).toBe(false)
      const page = queries.find(q => isAssetStatement(q.sql))!
      expect(page.parameters).toContain(USER)
      expect(page.sql).toContain('a.no_ai_usage = FALSE')
      await expect(gateway.enumeration({ ...input, projection: undefined, cursor: result.continuation.token! }))
        .rejects.toMatchObject({ code: 'stale_cursor' })
      await expect(gateway.enumeration({ ...input, count: 2, cursor: result.continuation.token! }))
        .rejects.toMatchObject({ code: 'stale_cursor' })
      const ordinary = await gateway.enumeration({ ...input, projection: undefined })
      expect(ordinary.records[0]).toHaveProperty('title', row.title)
      expect(ordinary.records[0]).toHaveProperty('copies')
      expect(queries.some(q => q.sql.includes('WITH originals AS MATERIALIZED'))).toBe(true)
    } finally { await db.destroy() }
  })
  it.each([
    { label: 'no current text', textRow: null },
    {
      label: 'current text',
      textRow: {
        extracted_version_id: '33333333-3333-4333-8333-333333333333',
        extracted_version_number: 1,
        extracted_version_updated_at: new Date('2026-09-25T10:00:00.000Z'),
        extracted_text: 'current PDF text',
        extracted_text_length: 16,
        extracted_text_content_hash: 'a'.repeat(64),
        extracted_text_revision_hash: 'b'.repeat(32),
        extracted_text_updated_at: new Date('2026-09-25T10:00:00.000Z'),
        extracted_text_source: 'pdf_native',
        extracted_text_coverage_status: 'complete',
        extracted_text_extraction_version: 'pdf-native-v1',
      },
    },
  ])('joins only the authorized current text version ($label)', async ({ textRow }) => {
    const { db, queries, queryAccess } = scriptedDb((sql) => {
      if (isMailboxLookup(sql)) return [{ id: 'mailbox' }]
      if (isAssetStatement(sql)) {
        return [
          {
            ...assetRow(ASSET),
            mime: 'application/pdf',
            current_version: 1,
            is_mail_attachment: true,
            ...(textRow ?? {}),
          },
        ]
      }
      return []
    })
    const result = await new DocumentReadAdapter(new WorkspaceDocumentReadGateway(db)).read({
      domain: 'document',
      tenantId: TENANT,
      userId: USER,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `asset:${ASSET}`,
    } as never)

    expect(result.meta.coverage).toMatchObject({
      complete_for_request: textRow !== null,
      predicate_exhausted: textRow !== null,
      negative_claims_allowed: textRow !== null,
    })
    expect(result.records).toHaveLength(1)
    const detailQuery = queries.find((query) => isAssetStatement(query.sql))!
    expect(queryAccess.get(detailQuery)).toEqual({ readOnly: true, kind: 'audited_read' })
    expect(carriesOwnerScope(detailQuery)).toBe(true)
    expect(detailQuery.sql).toContain('v.version_number = a.current_version')
    expect(detailQuery.sql).toContain('v.deleted_at IS NULL')
    expect(detailQuery.sql).toContain('t.asset_version_id = v.id')
    expect(detailQuery.sql).not.toContain('AS extracted_versions')
    expect(queries.filter((query) => isAssetStatement(query.sql))).toHaveLength(1)
    if (textRow) {
      expect(result.records[0]).toMatchObject({
        extracted_text: 'current PDF text',
        extracted_text_version_id: textRow.extracted_version_id,
        extracted_text_version: 1,
      })
    } else {
      expect(result.records[0]).toMatchObject({
        extracted_text: null,
        extracted_text_available: false,
      })
    }
    expect(JSON.stringify(result.records[0])).not.toContain('text_extracted_version_count')
  })

  it('scopes the page, the match count and the non-ready disclosure alike, and marks the owner attachment', async () => {
    const { db, queries } = scriptedDb((sql) => {
      if (isMailboxLookup(sql)) return [{ id: 'mailbox' }]
      if (sql.includes('AS matched')) return [{ ids: [ASSET, WORKSPACE_ASSET], matched: 2, non_ready: 0 }]
      if (sql.includes('AS non_ready')) return [{ non_ready: 0 }]
      if (isAssetStatement(sql)) {
        return [
          { ...assetRow(ASSET), is_mail_attachment: true },
          { ...assetRow(WORKSPACE_ASSET), is_mail_attachment: false },
        ]
      }
      return []
    })
    const gateway = new WorkspaceDocumentReadGateway(db)

    const result = await gateway.recency({
      domain: 'document',
      tenantId: TENANT,
      userId: USER,
      answerContract: 'list',
      readMode: 'recency',
      count: 10,
      selectors: [{ selector_type: 'filename_or_title', text: 'term-sheet' }],
    } as never)

    const assetStatements = queries.filter((query) => isAssetStatement(query.sql))
    expect(assetStatements).toHaveLength(3)
    for (const statement of assetStatements) expect(carriesOwnerScope(statement)).toBe(true)

    const [own, workspace] = result.records
    expect(own).toMatchObject({
      ref: `asset:${ASSET}`,
      visibility: { scope: 'private_mail_attachment', label: 'Private mail attachment' },
    })
    expect(workspace).not.toHaveProperty('visibility')
    // The marker is a column of the page statement, and the flag itself is not a record field.
    const page = assetStatements.find((query) => query.sql.includes('LIMIT'))!
    expect(selectsFlag(page.sql)).toBe(true)
    expect(own).not.toHaveProperty('is_mail_attachment')
    expect(result.limitations.join(' ')).toContain(
      'private to the member whose mailbox received it'
    )
  })

  it('reads no mail attachment and no provenance marker for a user without an active mailbox', async () => {
    const { db, queries } = scriptedDb((sql) => {
      if (sql.includes('AS matched')) return [{ matched: 1 }]
      if (sql.includes('AS non_ready')) return [{ non_ready: 0 }]
      if (isAssetStatement(sql)) return [assetRow(WORKSPACE_ASSET)]
      return []
    })
    const gateway = new WorkspaceDocumentReadGateway(db)

    const result = await gateway.recency({
      domain: 'document',
      tenantId: TENANT,
      userId: USER,
      answerContract: 'list',
      readMode: 'recency',
      count: 10,
    } as never)

    const page = queries.find(
      (query) => isAssetStatement(query.sql) && query.sql.includes('ORDER BY')
    )!
    // The scope is still applied (it excludes every mail attachment); no marker is read for it.
    expect(page.sql).toContain('public.email_attachment')
    expect(queries.some((query) => selectsFlag(query.sql))).toBe(false)
    expect(result.records[0]).not.toHaveProperty('visibility')
  })

  it('refuses a detail read the scope empties with the one not-found refusal', async () => {
    const { db, queries, queryAccess } = scriptedDb((sql) => (isMailboxLookup(sql) ? [{ id: 'mailbox' }] : []))
    const gateway = new WorkspaceDocumentReadGateway(db)

    await expect(
      gateway.detail({
        domain: 'document',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: `asset:${ASSET}`,
        count: 1,
      } as never)
    ).rejects.toMatchObject({ name: 'ReadAdapterRequestError', code: 'not_found' })

    const lookup = queries.find((query) => isAssetStatement(query.sql))!
    expect(queryAccess.get(lookup)).toEqual({ readOnly: true, kind: 'audited_read' })
    expect(carriesOwnerScope(lookup)).toBe(true)
  })
})

describe('document list current transcript source metadata', () => {
  it.each(['enumeration', 'discovery'] as const)('%s pins original audio to current text and excludes only known unreadable derivatives', async (mode) => {
    const version = '33333333-3333-4333-8333-333333333333'
    const { db, queries } = scriptedDb((sql) => {
      if (sql.includes('ORDER BY a.created_at DESC')) return [{
        ...assetRow(ASSET), original_filename: 'meeting.m4a', mime: 'audio/mp4',
        asset_version_id: version, extracted_text_available: true,
        extracted_text_coverage_status: 'partial', is_audio_derived: false,
      }]
      return []
    })
    const gateway = new WorkspaceDocumentReadGateway(db)
    const input = { domain: 'document', tenantId: TENANT, userId: USER,
      answerContract: 'list', readMode: 'enumeration', count: 10 } as const
    const result = mode === 'enumeration' ? await gateway.enumeration(input) :
      await gateway.discovery(input, { mailboxAccess: {
        use: 'reading' as const, tenantId: TENANT, mailboxOwnerUserId: USER, hasActiveMailbox: false,
      } as never })
    const page = queries.find(query => query.sql.includes('ORDER BY a.created_at DESC'))!
    expect(page.sql).toContain('preview_version.version_number = a.current_version')
    expect(page.sql).toContain('preview_version.deleted_at IS NULL')
    expect(page.sql).toContain('preview_text.asset_version_id = preview_version.id')
    expect(page.sql).toContain('NOT ((a.work_capture_derived_from_asset_id IS NOT NULL')
    expect(page.sql).toContain("preview_version.metadata->>'source'")
    expect(page.sql).toContain("COALESCE(preview_text.text_plain, '') <> ''")
    expect(page.sql).toContain("'audio_transcription_derived'")
    expect(page.parameters).toContain(TENANT)
    expect(page.sql).toContain('no_ai_usage')
    expect(result.records[0]).toMatchObject({ ref: `asset:${ASSET}`, asset_id: ASSET,
      asset_version_id: version, extracted_text_available: true, text_readiness: 'available',
      extracted_text_coverage_status: 'partial', is_audio_derived: false })
    expect(result.records[0]).not.toHaveProperty('extracted_text')
    expect(result.limitations.join(' ')).toContain('without non-empty stored text')
    if (mode === 'enumeration') expect(page.sql).not.toContain("a.mime LIKE 'audio/%'")
  })

  it('retains ordinary documents with no text and applies derivative admission to selected counts too', async () => {
    const { db, queries } = scriptedDb(sql => {
      if (sql.includes('AS matched')) return [{ ids: [ASSET], matched: 1, non_ready: 0 }]
      if (sql.includes('ORDER BY a.created_at DESC')) return [{
        ...assetRow(ASSET), asset_version_id: null, extracted_text_available: false,
        extracted_text_coverage_status: null, is_audio_derived: false,
      }]
      return []
    })
    const result = await new WorkspaceDocumentReadGateway(db).enumeration({ domain: 'document',
      tenantId: TENANT, userId: USER, answerContract: 'list', readMode: 'enumeration', count: 10,
      selectors: [{ selector_type: 'filename_or_title', text: 'term-sheet' }] })
    expect(result.records[0]).toMatchObject({ original_filename: 'term-sheet.pdf',
      asset_version_id: null, extracted_text_available: false, text_readiness: 'unavailable' })
    const count = queries.find(query => query.sql.includes('AS matched'))!
    expect(count.sql).toContain('preview_version.version_number = a.current_version')
    expect(count.sql).toContain('NOT ((a.work_capture_derived_from_asset_id IS NOT NULL')
    expect(count.sql).toContain("'audio_transcription_derived'")
    expect(count.sql).toContain('no_ai_usage')
    expect(count.parameters).toContain(TENANT)
  })
})
