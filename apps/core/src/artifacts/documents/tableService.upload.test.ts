import { afterEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

const stored = vi.hoisted(() => ({ contentType: '', bytes: Buffer.alloc(0), version: { mime: '', filename: '' } }))
vi.mock('../../config/env', async () => ({ ...(await import('../../config/env-loader')),
  env: { SARA_CORE_API_ONLY: true, SUPABASE_URL: 'http://storage.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test' } }))
vi.mock('../../lib/auth', () => ({ getSupabaseServiceClient: () => ({ storage: { from: () => ({
  info: async () => ({ data: { size: stored.bytes.length, contentType: stored.contentType }, error: null }),
}) } }) }))
vi.mock('../../services/TenantAccessService', async (original) => ({ ...await original<object>(),
  TenantAccessService: class { async resolveTenantContextFresh() { return { memberships: [{ tenant_id: 'tenant', role: 'user' }] } } } }))
vi.mock('../../services/read-adapters/WorkspaceDocumentReadGateway', () => ({ WorkspaceDocumentReadGateway: class {
  async resolveOwnedDocumentVersion() {
    return { ...stored.version, assetVersionId: '00000000-0000-4000-8000-000000000004', sizeBytes: stored.bytes.length }
  }
} }))

import { AssetService, detectAssetContentMime } from '../../services/AssetService'
import { extractTextFromBytes, readXlsxRows } from '../../services/assetTextExtraction'
import { createPlaygroundTableService } from './tableService'

const assetRef = '00000000-0000-4000-8000-000000000003'
const text = 'Artikel;Preis;Ort\r\nGröße B;20,50;Mödling\r\n'
const rows = [['Artikel', 'Preis', 'Ort'], ['Größe B', '20,50', 'Mödling']]
const win1252 = Buffer.from(text, 'latin1')
const utf16le = Buffer.from('﻿' + text, 'utf16le')
const utf16be = Buffer.from(utf16le).swap16()
const repeated = (bytes: Buffer) => Buffer.concat([bytes, ...Array.from({ length: 3000 }, () => bytes.subarray(-40))])

afterEach(() => vi.unstubAllGlobals())

/** The finalize step of an upload: content type read back from the stored object, in chunks. */
async function storedMime(bytes: Buffer, contentType: string, filename: string) {
  stored.bytes = bytes
  stored.contentType = contentType
  vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ start(controller) {
    for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.subarray(at, at + 7))
    controller.close()
  } })))
  const observed = await new AssetService({} as never).inspectStorageObject('assets', `tenant/t/asset/a/v/1/${filename}`)
  return observed.mime
}

async function openTable(mime: string, filename: string) {
  stored.version = { mime, filename }
  const table = createPlaygroundTableService({ tenantId: 'tenant', user: { id: 'user' } }, {
    db: {} as never, readVersion: (async () => ({ bytes: stored.bytes })) as never })
  const signal = new AbortController().signal
  const opened: any = await table('table.open', { assetRef }, signal)
  const page: any = opened.tableId ? await table('table.rows', { tableId: opened.tableId, sheet: opened.sheets[0].name }, signal) : null
  return { opened, page }
}

describe('uploaded CSV from upload to table.rows', () => {
  it.each([['windows-1252', win1252], ['utf-16le', utf16le], ['utf-16be', utf16be]] as const)(
    'reads a %s CSV with semicolons and decimal commas', async (encoding, bytes) => {
      const mime = await storedMime(bytes, 'application/vnd.ms-excel', 'bank.csv')
      expect(mime).toBe('text/plain')
      const extracted = await extractTextFromBytes({ bytes, mime, filename: 'bank.csv', jobType: 'text_extract' })
      expect(extracted.text).toBe(text)
      const { page } = await openTable(mime, 'bank.csv')
      expect(page.rows).toEqual(rows)
      expect(page.coverage.limitations).toEqual([`text_encoding:${encoding}`])
    })

  it.each([['windows-1252', win1252], ['utf-16le', utf16le]] as const)(
    'recognises a %s file longer than the sniffed prefix', async (_encoding, bytes) => {
      expect(await storedMime(repeated(bytes), 'text/csv', 'big.csv')).toBe('text/csv')
    })

  it.each([
    ['a NUL byte', Buffer.concat([win1252, Buffer.from([0])]), 'text/csv', 'a.csv', 'application/octet-stream'],
    ['binary behind a UTF-16 mark', Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x01, 0x00]), 'text/csv', 'a.csv', 'audio/mpeg'],
    ['a file that does not arrive as text', win1252, 'application/octet-stream', 'a.bin', 'application/octet-stream'],
  ])('leaves %s as before', async (_name, bytes, contentType, filename, mime) => {
    expect(await storedMime(bytes, contentType, filename)).toBe(mime)
  })

  it('applies the same rule to buffered ingestion', async () => {
    expect(await detectAssetContentMime(utf16le, 'application/octet-stream', 'a.csv')).toBe('text/plain')
    expect(await detectAssetContentMime(win1252, 'text/csv', 'a.csv')).toBe('text/csv')
  })
})

describe('table formats', () => {
  it.each([
    ['application/octet-stream', 'a.csv'], ['application/vnd.ms-excel', 'a.csv'], ['text/plain', 'a.csv'],
    ['text/tab-separated-values', 'a.tsv'], ['application/octet-stream', 'a.tsv'],
  ])('opens %s named %s', async (mime, filename) => {
    stored.bytes = Buffer.from(filename.endsWith('tsv') ? 'a\tb\n1,5\t2\n' : 'a;b\n1,5;2\n')
    expect((await openTable(mime, filename)).page.rows).toEqual([['a', 'b'], ['1,5', '2']])
  })

  it('refuses a plain text file', async () => {
    stored.bytes = Buffer.from('a;b\n')
    await expect(openTable('text/plain', 'a.txt')).rejects.toMatchObject({ code: 'DOCUMENT_FORMAT_UNSUPPORTED' })
  })

  it('gives XLSX dates as dates and keeps percentages raw; editors keep every raw value', async () => {
    const zip = new JSZip()
    zip.file('xl/workbook.xml', '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>')
    zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
    zip.file('xl/styles.xml', '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/><xf numFmtId="22"/></cellXfs></styleSheet>')
    zip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>46387</v></c>' +
      '<c r="B1" s="2"><v>0.15</v></c><c r="C1" s="3"><v>46387.5</v></c><c r="D1"><v>46387</v></c></row></sheetData></worksheet>')
    stored.bytes = await zip.generateAsync({ type: 'nodebuffer' })
    const { page } = await openTable('application/octet-stream', 'a.xlsx')
    expect(page.rows).toEqual([['2026-12-31', '0.15', '2026-12-31 12:00', '46387']])
    expect((await readXlsxRows(stored.bytes)).sheets[0].rows).toEqual([['46387', '0.15', '46387.5', '46387']])
  })
})
