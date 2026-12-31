import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { documentCopiesColumn, documentCopiesForPageQuery } from './documentReadSelectors'
import { withLocalTimeFields } from '../../ai-employees/canonical/tools/executor/localTimeFields'

import {
  DocumentReadAdapter,
  type DocumentReadGateway,
  type DocumentWorkspaceReadInput,
} from './DocumentReadAdapter'
import {
  DOCUMENT_DETAIL_DESCRIPTION_CHARS,
  DOCUMENT_TITLE_CHARS,
  MIME_CLASS_DISCLOSURE,
  documentMimeClass,
  documentPreviewRecord,
} from './WorkspaceDocumentReadGateway'

const USER = '10000000-0000-4000-8000-000000000001'
const TENANT = '00000000-0000-4000-8000-000000000001'

function input(overrides: Partial<DocumentWorkspaceReadInput> = {}): DocumentWorkspaceReadInput {
  return {
    domain: 'document',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    count: 3,
    ...overrides,
  }
}

function gateway(overrides: Partial<DocumentReadGateway> = {}): DocumentReadGateway {
  const result = {
    records: [{ ref: 'asset:1' }],
    source_refs: ['asset:1'],
    examined_count: 1,
    returned_count: 1,
    has_more: false,
    limitations: ['gateway limitation'],
    continuation: { supported: false, token: null },
    stage_timings: { query_ms: 5, status_count_ms: 2 },
  }
  return {
    recency: async () => ({ ...result }),
    enumeration: async () => ({ ...result }),
    detail: async () => ({ ...result }),
    ...overrides,
  }
}

function assetRow(index: number): Parameters<typeof documentPreviewRecord>[0] {
  return {
    id: `5e1d${String(index).padStart(4, '0')}-1111-4111-8111-111111111111`,
    title: `Angebot Wirtschaftsverband Q3 ${index}`,
    description: 'D'.repeat(900),
    original_filename: `angebot-wirtschaftsverband-q3-${index}.pdf`,
    mime: 'application/pdf',
    size_bytes: 482_113,
    status: 'ready',
    owner_id: USER,
    created_at: new Date('2026-08-20T09:00:00.000Z'),
    updated_at: new Date('2026-08-21T09:00:00.000Z'),
  }
}

describe('document read adapter: shape selection', () => {
  it('does not combine translated data.query predicates with a different document read shape', async () => {
    const adapter = new DocumentReadAdapter(gateway({ enumeration: async () => { throw new Error('must not read') } }))
    const dataQuery = { text: 'ASMÖ', direction: 'desc' as const }
    for (const change of [
      { readMode: 'detail' as const, recordRef: 'asset:1' },
      { readMode: 'enumeration' as const, selectors: [{ selector_type: 'filename_or_title' as const, text: 'other' }] },
      { readMode: 'enumeration' as const, dateRange: { from: '2026-10-15T00:00:00Z' } },
      { readMode: 'enumeration' as const, projection: 'filename_inventory' as const },
    ]) await expect(adapter.read(input({ dataQuery, ...change }))).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('filename inventory rejects non-list/detail shapes and inconsistent page sizes before reading', async () => {
    const adapter = new DocumentReadAdapter(gateway({ enumeration: async () => { throw new Error('must not read') } }))
    await expect(adapter.read(input({ projection: 'filename_inventory', readMode: 'detail', recordRef: 'asset:1' })))
      .rejects.toMatchObject({ code: 'invalid_request' })
    await expect(adapter.read(input({ projection: 'filename_inventory', readMode: 'enumeration', inventoryPageSize: 4 })))
      .rejects.toMatchObject({ code: 'invalid_request' })
    await expect(adapter.read(input({ readMode: 'enumeration', inventoryPageSize: 3 })))
      .rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('filename inventory recovers an oversized exact filename and every private citation field through byte cursors', async () => {
    const original = { ref: 'asset:11111111-1111-4111-8111-111111111111',
      asset_id: '11111111-1111-4111-8111-111111111111', asset_version_id: '22222222-2222-4222-8222-222222222222',
      original_filename: '長い名前'.repeat(18000),
      visibility: { scope: 'private_mail_attachment', shareable: false, detail: 'Mailbox owner only' },
      parent_mails: [{ ref: 'email_message:33333333-3333-4333-8333-333333333333', subject: 'Full subject'.repeat(4000),
        sent_at: '2026-10-18T08:00:00Z', from: { name: 'Sender', email: 'sender@example.invalid' } }] }
    const source = { records: [original], source_refs: [original.ref, original.parent_mails[0].ref],
      examined_count: 1, returned_count: 1, has_more: false, limitations: ['Inventory only; full metadata remains available.'],
      continuation: { supported: true, token: null }, stage_timings: { query_ms: 1 } }
    const adapter = new DocumentReadAdapter(gateway({ enumeration: async () => source }))
    let cursor: string | undefined
    let text = '', pages = 0
    do {
      const result = await adapter.read(input({ readMode: 'enumeration', projection: 'filename_inventory', count: 105, cursor, resultTimeZone: pages % 2 ? 'America/New_York' : 'Europe/Vienna' }))
      const fragment = result.records[0].content_fragment as { offset: number; text: string }
      expect(fragment.offset).toBe(Array.from(text).length)
      text += fragment.text
      expect(result.meta.coverage.complete_for_request).toBe(false)
      expect(result.meta.limitations.join(' ')).toContain('lossless JSON fragment')
      const warnings = result.meta.limitations.map(message => ({ code: 'READ_ADAPTER_LIMITATION', message }))
      if (result.meta.coverage.has_more) warnings.unshift({ code: 'RESULT_COUNT_INCOMPLETE', message: `Returned ${result.meta.coverage.returned_count} workspace records; additional matching records exist.` })
      const serialized = JSON.stringify(withLocalTimeFields({ result: { records: result.records, read_adapter_meta: result.meta, warnings,
        provenance: { source_refs: result.meta.source_refs } } }, pages % 2 ? 'America/New_York' : 'Europe/Vienna'), null, 2)
      expect(Buffer.byteLength(serialized) + 4096).toBeLessThanOrEqual(65536)
      expect(Buffer.byteLength(JSON.stringify(serialized)) + 4096).toBeLessThanOrEqual(65536)
      cursor = result.meta.continuation.token ?? undefined
      expect(++pages).toBeLessThan(30)
    } while (cursor)
    expect(pages).toBeGreaterThan(1)
    expect(JSON.parse(text).records).toEqual([original])
  })
  it('filename inventory budgets newly localized dated parent headers before native escaping', async () => {
    const records = Array.from({ length: 105 }, (_, i) => ({ ref: `asset:${i}`, asset_id: String(i), asset_version_id: `version:${i}`,
      original_filename: `dated-${i}-${'x'.repeat(160)}`, visibility: { scope: 'private_mail_attachment', shareable: false },
      parent_mails: [{ ref: `email_message:${i}`, sent_at: '2026-10-18T08:00:00Z', received_at: '2026-10-18T08:01:00Z', subject: 'subject'.repeat(30) }] }))
    const source = { records, source_refs: records.flatMap(r => [r.ref, r.parent_mails[0].ref]), examined_count: 105,
      returned_count: 105, has_more: false, limitations: [], continuation: { supported: true, token: null } }
    const adapter = new DocumentReadAdapter(gateway({ enumeration: async () => source }))
    let cursor: string | undefined, text = '', pages = 0
    do {
      const result = await adapter.read(input({ readMode: 'enumeration', projection: 'filename_inventory', count: 105, cursor, resultTimeZone: 'Europe/Vienna' }))
      const fragment = result.records[0].content_fragment as { offset: number; text: string }
      expect(fragment.offset).toBe(Array.from(text).length)
      text += fragment.text
      const warnings = result.meta.limitations.map(message => ({ code: 'READ_ADAPTER_LIMITATION', message }))
      if (result.meta.coverage.has_more) warnings.unshift({ code: 'RESULT_COUNT_INCOMPLETE', message: `Returned ${result.meta.coverage.returned_count} workspace records; additional matching records exist.` })
      const serialized = JSON.stringify(withLocalTimeFields({ result: { records: result.records, read_adapter_meta: result.meta, warnings,
        provenance: { source_refs: result.meta.source_refs } } }, 'Europe/Vienna'), null, 2)
      expect(Buffer.byteLength(JSON.stringify(serialized)) + 4096).toBeLessThanOrEqual(65536)
      cursor = result.meta.continuation.token ?? undefined
      expect(++pages).toBeLessThan(20)
    } while (cursor)
    expect(pages).toBeGreaterThan(1)
    expect(JSON.parse(text).records).toEqual(records)
  })
  it('cuts a page that is too large from the rows it has, with as many files as fit and a token behind the last one', async () => {
    const files = Array.from({ length: 30 }, (_, i) => ({ ref: `asset:${i}`, content: String(i % 10).repeat(9_000) }))
    const reads: number[] = []
    const pageOf = (count: number) => ({ records: files.slice(0, count), source_refs: files.slice(0, count).map(row => row.ref), examined_count: files.length,
      returned_count: count, has_more: true, limitations: [], continuation: { supported: true, token: `after:${count}` }, stage_timings: { query_ms: 1 } })
    const adapter = new DocumentReadAdapter(gateway({ enumeration: async ({ count }) => { reads.push(count); return { ...pageOf(count), shorter: pageOf } } }))
    const page = await adapter.read(input({ readMode: 'enumeration', count: 24 }))
    expect(reads).toEqual([24])
    expect(page.records).toEqual(files.slice(0, 6))
    expect(page.meta.coverage).toMatchObject({ returned_count: 6, has_more: true })
    expect(page.meta.continuation.token).toBe('after:6')
    expect(page.meta.source_refs).toEqual(files.slice(0, 6).map(row => row.ref))
  })
  it.each([[18_000, [24, 3], 3], [2_000, [24], 24], [70_000, [24, 1], 1]] as const)(
    'reads only page sizes that can fit when each file holds %i characters', async (characters, reads, returned) => {
      const files = Array.from({ length: 30 }, (_, i) => ({ ref: `asset:${i}`, content: String(i % 10).repeat(characters) }))
      const counts: number[] = []
      const adapter = new DocumentReadAdapter(gateway({ enumeration: async ({ count }) => {
        counts.push(count)
        const records = files.slice(0, count)
        return { records, source_refs: records.map(row => row.ref), examined_count: files.length, returned_count: records.length,
          has_more: true, limitations: [], continuation: { supported: true, token: `after:${count}` }, stage_timings: { query_ms: 1 } }
      } }))
      const page = await adapter.read(input({ readMode: 'enumeration', count: 24 }))
      expect(counts).toEqual(reads)
      if (characters > 65_536) return expect(page.meta.coverage.has_more).toBe(true)
      expect(page.records).toEqual(files.slice(0, returned))
      expect(page.meta.coverage).toMatchObject({ returned_count: returned, has_more: true })
      expect(page.meta.continuation.token).toBe(`after:${returned}`)
    })

  it('defaults to the recency shape', async () => {
    const result = await new DocumentReadAdapter(gateway()).read(input())

    expect(result.meta.query_shape).toBe('document.recency')
  })

  it('runs the enumeration and the direct lookup for their own read modes', async () => {
    const adapter = new DocumentReadAdapter(gateway())

    expect((await adapter.read(input({ readMode: 'enumeration' }))).meta.query_shape).toBe(
      'document.enumeration'
    )
    expect(
      (
        await adapter.read({
          ...input({ readMode: 'detail' }),
          recordRef: 'asset:5e1d0001-1111-4111-8111-111111111111',
        })
      ).meta.query_shape
    ).toBe('document.direct_lookup')
  })

  it('rejects a continuation token on a shape that has no continuation', async () => {
    // Accepting it and ignoring it is the exact failure the typed facade exists to kill: the caller
    // would page forever over the same first window and never be told why.
    await expect(
      new DocumentReadAdapter(gateway()).read(input({ readMode: 'recency', cursor: 'abc' }))
    ).rejects.toThrow(/applies to read_mode=enumeration and truncated read_mode=detail pages/)
  })

  it('refuses read_mode=detail without a record_ref', async () => {
    await expect(
      new DocumentReadAdapter(gateway()).read(input({ readMode: 'detail' }))
    ).rejects.toThrow(/read_mode=detail requires record_ref/)
  })
})

describe('document read adapter: what the envelope claims', () => {
  /**
   * `document.enumeration` is declared `temporal_scan`, not `enumeration`, and this is the
   * assertion that holds it there. Under the shared rule an `enumeration` kind reaches
   * AUTHORITATIVE on a `verify` contract regardless of coverage -- which for a keyset page that
   * stopped at its own LIMIT would be an unearned "and there are no others".
   */
  it('cannot deny from an enumeration page that did not exhaust its predicate', async () => {
    const result = await new DocumentReadAdapter(
      gateway({
        enumeration: async () => ({
          records: [{ ref: 'asset:1' }],
          source_refs: ['asset:1'],
          examined_count: 2,
          returned_count: 1,
          has_more: true,
          limitations: [],
          continuation: { supported: true, token: 'next' },
          stage_timings: { query_ms: 5, status_count_ms: 2 },
        }),
      })
    ).read(input({ readMode: 'enumeration', answerContract: 'verify', count: 1 }))

    expect(result.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.continuation).toEqual({ supported: true, token: 'next' })
  })

  it('carries the gateway limitations and both stage timings', async () => {
    const result = await new DocumentReadAdapter(gateway()).read(input())

    expect(result.meta.limitations).toContain('gateway limitation')
    expect(result.meta.stage_timings).toEqual({ query_ms: 5, status_count_ms: 2 })
    expect(result.meta.authority.entity).toBe('document')
  })

  it('keeps a one-page legacy detail read complete, authoritative and cursor-free', async () => {
    const result = await new DocumentReadAdapter(gateway()).read(
      input({
        readMode: 'detail',
        recordRef: 'asset:5e1d0001-1111-4111-8111-111111111111',
        answerContract: 'fact',
      })
    )

    expect(result.meta.coverage.complete_for_request).toBe(true)
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
    expect(result.meta.limitations).toEqual(['gateway limitation'])
  })

  it('tells the model to finish document-detail pages before answering a whole-document request', async () => {
    const partial = {
      records: [{ ref: 'asset:1', extracted_text: 'first page' }],
      source_refs: ['asset:1'],
      examined_count: 1,
      returned_count: 1,
      has_more: true,
      limitations: ['Stored text characters 1-8000 of 14511.'],
      continuation: { supported: true, token: 'opaque-next-document-page' },
      stage_timings: { query_ms: 5 },
    }
    const adapter = new DocumentReadAdapter(
      gateway({ detail: async () => partial, enumeration: async () => partial })
    )
    const result = await adapter.read(
      input({ readMode: 'detail', recordRef: 'asset:1', answerContract: 'fact' })
    )

    const guidance = result.meta.limitations.join('\n')
    expect(guidance).toContain('Stored text characters 1-8000 of 14511.')
    expect(guidance).toContain('same record_ref and original scope')
    expect(guidance).toContain('document_cursor copied verbatim from meta.continuation.token')
    expect(guidance).toContain('has_more=false BEFORE answering')
    expect(guidance).toContain('Do not offer the remaining pages as a separate optional request')
    expect(guidance).toContain('specific passage')
    expect(guidance).toContain('If continuation fails, report the unread remainder honestly')
    expect(result.meta.coverage.complete_for_request).toBe(false)
    expect(result.meta.continuation).toEqual(partial.continuation)

    const enumeration = await adapter.read(input({ readMode: 'enumeration' }))
    expect(enumeration.meta.limitations).toEqual(partial.limitations)
    const unsupported = await new DocumentReadAdapter(
      gateway({
        detail: async () => ({
          ...partial,
          continuation: { supported: false, token: null },
        }),
      })
    ).read(input({ readMode: 'detail', recordRef: 'asset:1' }))
    expect(unsupported.meta.limitations).toEqual(partial.limitations)
  })

  it('keeps a terminal document-description continuation partial after its last page', async () => {
    const terminalTail = {
      records: [{ ref: 'asset:1', description: 'tail', description_truncated: false }],
      source_refs: ['asset:1'],
      examined_count: 1,
      returned_count: 1,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
      limitations: ['This page returned the final description characters.'],
      continuation: { supported: false, token: null },
      stage_timings: { query_ms: 5, text_count_ms: 2 },
    }
    const result = await new DocumentReadAdapter(
      gateway({ detail: async () => terminalTail })
    ).read(
      input({
        readMode: 'detail',
        recordRef: 'asset:5e1d0001-1111-4111-8111-111111111111',
        cursor: 'opaque-document-detail-continuation',
        answerContract: 'fact',
      })
    )

    expect(result.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })
})

describe('document mime-class mapping', () => {
  it('maps the measured mime population and calls everything else other', () => {
    // The measured top of this tenant: pdf 596, png 240, html 66, jpeg 58, csv 50.
    expect(documentMimeClass('application/pdf')).toBe('document')
    expect(documentMimeClass('image/png')).toBe('image')
    expect(documentMimeClass('image/jpeg')).toBe('image')
    expect(documentMimeClass('text/html')).toBe('web')
    expect(documentMimeClass('text/csv')).toBe('spreadsheet')
    expect(
      documentMimeClass('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    ).toBe('document')
    expect(documentMimeClass('application/zip')).toBe('other')
  })

  it('discloses the mapping in a sentence built from the mapping itself', () => {
    expect(MIME_CLASS_DISCLOSURE).toContain('application/pdf')
    expect(MIME_CLASS_DISCLOSURE).toContain('image/*')
    expect(MIME_CLASS_DISCLOSURE).toContain('mime_class=other')
  })
})

describe('document preview projection', () => {
  it('carries exactly the allow-listed fields and never the description at preview level', () => {
    const record = documentPreviewRecord(assetRow(1), { userId: USER, level: 'preview' })

    expect(Object.keys(record).sort()).toEqual(
      [
        'created_at',
        'mime',
        'mime_class',
        'original_filename',
        'owned_by_me',
        'ref',
        'size_bytes',
        'status',
        'title',
        'updated_at',
      ].sort()
    )
    expect(JSON.stringify(record)).not.toContain('DDD')
  })

  it('adds a bounded, marked description at detail level', () => {
    const record = documentPreviewRecord(assetRow(1), { userId: USER, level: 'detail' })

    expect(record.description).toBe('D'.repeat(DOCUMENT_DETAIL_DESCRIPTION_CHARS))
    expect(record.description_truncated).toBe(true)
  })

  it('pages descriptions by Unicode code point without splitting a character', () => {
    const row = { ...assetRow(1), description: '😀'.repeat(401) }
    const first = documentPreviewRecord(row, { userId: USER, level: 'detail' })
    const last = documentPreviewRecord(row, {
      userId: USER,
      level: 'detail',
      descriptionOffset: DOCUMENT_DETAIL_DESCRIPTION_CHARS,
    })

    expect(Array.from(String(first.description))).toHaveLength(DOCUMENT_DETAIL_DESCRIPTION_CHARS)
    expect(first.description).toBe('😀'.repeat(DOCUMENT_DETAIL_DESCRIPTION_CHARS))
    expect(first.description_truncated).toBe(true)
    expect(last.description).toBe('😀')
    expect(last.description_truncated).toBe(false)
  })

  it('cuts an overlong title', () => {
    const record = documentPreviewRecord(
      { ...assetRow(1), title: 'T'.repeat(400) },
      { userId: USER, level: 'preview' }
    )

    expect(String(record.title)).toHaveLength(DOCUMENT_TITLE_CHARS)
  })

  /**
   * The design brief predicted "20 documents much less than 6 KB". Measured against a row shaped
   * like the real population (a long descriptive PDF filename, which is what an upload actually
   * carries): **6,781 bytes for 20 documents, 339 bytes per document** — close to the estimate and
   * just over it. 8 KB is that measurement plus room for roughly two more fields.
   */
  it('keeps 20 documents inside the measured preview budget', () => {
    const records = Array.from({ length: 20 }, (_, index) =>
      documentPreviewRecord(assetRow(index), { userId: USER, level: 'preview' })
    )
    const bytes = Buffer.byteLength(JSON.stringify(records), 'utf8')

    expect(bytes).toBeLessThan(8 * 1024)
  })
})


describe('document copies: checksum lookup and text fallback', () => {
  it('keeps binary lookup indexable and confines text matching to checksum-free versions in both reads', () => {
    const db = new Kysely<unknown>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const access = { tenantId: TENANT, mailboxOwnerUserId: USER, hasActiveMailbox: true }
    const detail = documentCopiesColumn(access).compile(db).sql
    const page = documentCopiesForPageQuery(access, [assetRow(1).id]).compile(db).sql
    for (const [query, version] of [[detail, 'copy_version'], [page, 'version']]) {
      const candidates = query.split('matching_versions AS MATERIALIZED (')[1].split('UNION ALL')
      expect(candidates).toHaveLength(2)
      expect(candidates[0]).not.toContain('public.asset_text')
      expect(candidates[0]).toContain(`${version}.deleted_at IS NULL`)
      expect(candidates[0]).toContain(`${version}.checksum IS NOT NULL`)
      expect(candidates[1]).toContain(`(${version}.checksum IS NULL OR ${version}.checksum = '')`)
      expect(query).toContain('copy.current_version = candidate.version_number')
      expect(query).toContain('copy.no_ai_usage = FALSE')
      expect(query).toContain("copy.status <> 'deleted'")
      expect(query).toContain('copy.deleted_at IS NULL')
    }
    expect(detail).toContain('copy_version.checksum = original_version.checksum')
    expect(detail).toContain("NULLIF(original_version.checksum, '') IS NULL")
    expect(page).toContain("version.checksum IN (SELECT checksum FROM originals WHERE NULLIF(checksum, '') IS NOT NULL)")
    expect(page).toContain("SELECT identity FROM originals WHERE NULLIF(checksum, '') IS NULL AND identity IS NOT NULL")
    // The page looks its texts up by their stored key instead of reading every version without a checksum.
    expect(page).toContain('JOIN public.asset_text text ON text.content_identity = ')
  })

  it.each([
    { count: 3, basis: 'identical_file_bytes', group_ref: 'binary:test-checksum' },
    { count: 2, basis: 'identical_stored_extracted_text', group_ref: 'text:test-text-hash' },
  ])('preserves $basis counts and identities in detail and enumeration', async copies => {
    const records = Array.from({ length: copies.count }, (_, index) => ({ ref: `asset:${assetRow(index).id}`, copies }))
    const source = { records, source_refs: records.map(record => record.ref), examined_count: records.length,
      returned_count: records.length, has_more: false, limitations: [], continuation: { supported: false, token: null } }
    const adapter = new DocumentReadAdapter(gateway({ detail: async () => source, enumeration: async () => source }))
    for (const readMode of ['detail', 'enumeration'] as const) {
      const result = await adapter.read(input({ readMode, recordRef: readMode === 'detail' ? records[0].ref : undefined }))
      expect(result.records.map(record => record.copies)).toEqual(records.map(record => record.copies))
    }
  })
})
