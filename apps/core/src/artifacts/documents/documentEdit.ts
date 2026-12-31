import { createHash } from 'node:crypto'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from '@cantoo/pdf-lib'
import Docxtemplater from 'docxtemplater'
// PizZip is used under its MIT license.
import PizZip from 'pizzip'
import JSZip from 'jszip'
import { XMLParser } from 'fast-xml-parser'
import { posix } from 'node:path'
import type { FastifyRequest } from 'fastify'
import { createPlaygroundDocumentReader } from './tableService'
import { extractTextFromBytes, readXlsxRows } from '../../services/assetTextExtraction'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { canonicalArtifactService } from '../service'

export type DocumentEdit =
  | { type: 'docx.fillTemplate'; values: Record<string, string | number | boolean> }
  | { type: 'pdf.replaceWord'; find: string; replace: string }
  | { type: 'xlsx.setCell'; sheet: string; cell: string; value: string | number | boolean | null }

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const STANDARD_FONTS = new Set(['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique', 'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'])

/** Refuse fonts for which character coverage cannot be established without inspecting embedded glyph maps. */
function requireStandardFonts(document: PDFDocument) {
  for (const page of document.getPages()) {
    const resources = page.node.Resources()
    const fonts = resources?.lookupMaybe(PDFName.of('Font'), PDFDict)
    if (!fonts) throw new Error('PDF_FONT_UNAVAILABLE')
    for (const [, reference] of fonts.entries()) {
      const font = document.context.lookup(reference, PDFDict)
      const subtype = font.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText()
      const base = font.lookupMaybe(PDFName.of('BaseFont'), PDFName)?.decodeText()
      const encoding = font.lookupMaybe(PDFName.of('Encoding'), PDFName)?.decodeText()
      if (subtype !== 'Type1' || !base || !STANDARD_FONTS.has(base) || (encoding && encoding !== 'WinAnsiEncoding') || font.has(PDFName.of('FontDescriptor')))
        throw new Error('PDF_UNSUPPORTED_FONT_OR_GLYPH_COVERAGE')
    }
  }
}

/** Rewrite a single unescaped string operand in a text-show operator; never cover the old text. */
async function replacePdfWord(bytes: Buffer, find: string, replace: string): Promise<Buffer> {
  if (!find || !replace || !/^[\x20-\x7e]+$/.test(find) || !/^[\x20-\x7e]+$/.test(replace) || /[()\\]/.test(find + replace)) throw new Error('PDF_TEXT_UNSUPPORTED')
  const extracted = await extractTextFromBytes({ bytes, mime: 'application/pdf', jobType: 'text_extract' })
  if (extracted.status === 'failed' || extracted.text.split(find).length !== 2) throw new Error('PDF_TEXT_NOT_UNIQUE_OR_UNREADABLE')
  const document = await PDFDocument.load(bytes)
  requireStandardFonts(document)
  const changes: Array<{ ref: PDFRef; content: string }> = []
  let matches = 0
  const encodedFind = Buffer.from(find, 'latin1').toString('hex').toUpperCase()
  const encodedReplace = Buffer.from(replace, 'latin1').toString('hex').toUpperCase()
  for (const page of document.getPages()) {
    const contents = page.node.Contents()
    const refs = contents instanceof PDFArray ? contents.asArray() : [page.node.get(PDFName.of('Contents'))]
    for (const ref of refs) {
      if (!(ref instanceof PDFRef)) throw new Error('PDF_DIRECT_STREAM_UNSUPPORTED')
      const stream = document.context.lookup(ref)
      if (!(stream instanceof PDFRawStream)) throw new Error('PDF_STREAM_UNSUPPORTED')
      const content = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
      const updated = content.replace(/\(([^()\\]*)\)\s*Tj|<([0-9a-fA-F]+)>\s*Tj/g, (whole, literal: string | undefined, hex: string | undefined) => {
        const source = literal ?? hex!.toUpperCase()
        const needle = literal === undefined ? encodedFind : find
        const replacement = literal === undefined ? encodedReplace : replace
        const at = source.indexOf(needle)
        if (at < 0) return whole
        if (source.indexOf(needle, at + needle.length) !== -1) { matches += 2; return whole }
        matches++
        const changed = source.slice(0, at) + replacement + source.slice(at + needle.length)
        return literal === undefined ? `<${changed}> Tj` : `(${changed}) Tj`
      })
      if (updated !== content) changes.push({ ref, content: updated })
    }
  }
  if (matches !== 1) throw new Error(matches ? 'PDF_TEXT_NOT_UNIQUE' : 'PDF_TEXT_NOT_IN_SINGLE_STRING')
  for (const change of changes) document.context.assign(change.ref, document.context.flateStream(Buffer.from(change.content, 'latin1')))
  const result = Buffer.from(await document.save())
  const verified = await extractTextFromBytes({ bytes: result, mime: 'application/pdf', jobType: 'text_extract' })
  if (verified.status === 'failed' || verified.text !== extracted.text.replace(find, replace)) throw new Error('PDF_REPLACEMENT_VERIFICATION_FAILED')
  return result
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const xmlEscape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const asArray = (value: unknown): any[] => value == null ? [] : Array.isArray(value) ? value : [value]

/** Keep every package member and every worksheet cell except the requested cell unchanged. */
async function setXlsxCell(bytes: Buffer, edit: Extract<DocumentEdit, { type: 'xlsx.setCell' }>): Promise<Buffer> {
  if (typeof edit.sheet !== 'string' || typeof edit.cell !== 'string' || !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(edit.cell) ||
      !(edit.value === null || ['string', 'number', 'boolean'].includes(typeof edit.value)) ||
      (typeof edit.value === 'number' && !Number.isFinite(edit.value))) throw new Error('XLSX_EDIT_INVALID')
  const [, col, rowText] = /^([A-Z]+)([1-9][0-9]*)$/.exec(edit.cell)!
  const column = [...col].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0), row = Number(rowText)
  if (column > 16384 || row > 1048576) throw new Error('XLSX_CELL_OUT_OF_RANGE')
  const checked = await readXlsxRows(bytes)
  if (!checked.complete) throw new Error(`XLSX_SOURCE_INCOMPLETE: ${checked.limitations.join('; ')}`)
  const zip = await JSZip.loadAsync(bytes)
  const workbook = await zip.file('xl/workbook.xml')?.async('string')
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  if (!workbook || !rels) throw new Error('XLSX_PACKAGE_INVALID')
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseAttributeValue: false })
  const sheets = asArray(parser.parse(workbook)?.workbook?.sheets?.sheet)
  const sheet = sheets.find(item => item['@_name'] === edit.sheet)
  if (!sheet) throw new Error('XLSX_SHEET_NOT_FOUND')
  const rel = asArray(parser.parse(rels)?.Relationships?.Relationship).find(item => item['@_Id'] === sheet['@_id'] && String(item['@_TargetMode'] ?? '').toLowerCase() !== 'external')
  if (!rel || typeof rel['@_Target'] !== 'string' || rel['@_Target'].includes('\\')) throw new Error('XLSX_SHEET_RELATIONSHIP_INVALID')
  const target = rel['@_Target'].replace(/^\/+/, '')
  const path = posix.normalize(target.startsWith('xl/') ? target : posix.join('xl', target))
  if (!path.startsWith('xl/') || path.includes('/../')) throw new Error('XLSX_SHEET_RELATIONSHIP_INVALID')
  const file = zip.file(path)
  if (!file) throw new Error('XLSX_SHEET_UNAVAILABLE')
  let xml = await file.async('string')
  if (!/<sheetData(?:\s[^>]*)?>/.test(xml)) throw new Error('XLSX_SHEET_LAYOUT_UNSUPPORTED')
  const worksheet = parser.parse(xml)?.worksheet
  for (const merged of asArray(worksheet?.mergeCells?.mergeCell)) {
    const range = /^([A-Z]+)([1-9][0-9]*):([A-Z]+)([1-9][0-9]*)$/.exec(String(merged['@_ref'] ?? ''))
    if (!range) throw new Error('XLSX_MERGED_RANGE_INVALID')
    const columnNumber = (name: string) => [...name].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
    if (column >= columnNumber(range[1]) && column <= columnNumber(range[3]) && row >= Number(range[2]) && row <= Number(range[4])) throw new Error('XLSX_MERGED_CELL_UNSUPPORTED')
  }
  const cellPattern = new RegExp(`<c\\b([^>]*\\br=["']${edit.cell}["'][^>]*?)(?:\\s*\\/>|>([\\s\\S]*?)<\\/c>)`, 'g')
  let count = 0
  if (typeof edit.value === 'string' && /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(edit.value)) throw new Error('XLSX_TEXT_INVALID')
  const body = edit.value === null ? '' : typeof edit.value === 'string' ? `<is><t xml:space="preserve">${xmlEscape(edit.value)}</t></is>` : `<v>${typeof edit.value === 'boolean' ? (edit.value ? '1' : '0') : String(edit.value)}</v>`
  const type = typeof edit.value === 'string' ? 'inlineStr' : typeof edit.value === 'boolean' ? 'b' : null
  const cellXml = (attributes: string) => {
    const attrs = attributes.replace(/\s+t\s*=\s*["'][^"']*["']/g, '').replace(/\/$/, '').trimEnd()
    return `<c${attrs}${type ? ` t="${type}"` : ''}>${body}</c>`
  }
  xml = xml.replace(cellPattern, (original: string, attrs: string, content: string | undefined) => {
    if (content && /<f(?:\s|>)/.test(content)) throw new Error('XLSX_FORMULA_CELL_UNSUPPORTED')
    count++; return cellXml(attrs)
  })
  if (count > 1) throw new Error('XLSX_DUPLICATE_CELL')
  if (count === 0) {
    // Expanding the used range changes worksheet metadata; refuse rather than silently hiding a new cell.
    const dimension = /<dimension\b[^>]*\bref=["']([A-Z]+)([1-9][0-9]*)(?::([A-Z]+)([1-9][0-9]*))?["']/.exec(xml)
    if (!dimension) throw new Error('XLSX_INSERT_OUTSIDE_KNOWN_RANGE')
    const colNumber = (name: string) => [...name].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
    if (column < colNumber(dimension[1]) || column > colNumber(dimension[3] ?? dimension[1]) || row < Number(dimension[2]) || row > Number(dimension[4] ?? dimension[2])) throw new Error('XLSX_INSERT_OUTSIDE_KNOWN_RANGE')
    const created = cellXml(` r="${edit.cell}"`)
    const rowPattern = new RegExp(`<row\\b([^>]*\\br=["']${row}["'][^>]*?)(?:\\s*\\/>|>([\\s\\S]*?)<\\/row>)`)
    const match = rowPattern.exec(xml)
    if (match) {
      let inserted = false
      const rowBody = (match[2] ?? '').replace(/<c\b[^>]*\br=["']([A-Z]+)[0-9]+["'][^>]*(?:\/>|>[\s\S]*?<\/c>)/g, (cell: string, name: string) => {
        const n = [...name].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0)
        if (!inserted && n > column) { inserted = true; return created + cell }
        return cell
      })
      xml = xml.replace(rowPattern, () => `<row${match[1].replace(/\/$/, '').trimEnd()}>${rowBody}${inserted ? '' : created}</row>`)
    } else {
      let inserted = false
      const rowXml = `<row r="${row}">${created}</row>`
      xml = xml.replace(/<sheetData(\s[^>]*)?>([\s\S]*?)<\/sheetData>/, (_all, attrs = '', contents: string) => {
        const rows = contents.replace(/<row\b[^>]*\br=["']([0-9]+)["'][^>]*(?:\/>|>[\s\S]*?<\/row>)/g, (entry: string, index: string) => {
          if (!inserted && Number(index) > row) { inserted = true; return rowXml + entry }
          return entry
        })
        return `<sheetData${attrs}>${rows}${inserted ? '' : rowXml}</sheetData>`
      })
    }
  }
  zip.file(path, xml)
  const edited = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const verified = await readXlsxRows(edited)
  const value = verified.sheets.find(item => item.name === edit.sheet)?.rows[row - 1]?.[column - 1] ?? ''
  if (!verified.complete || value !== (edit.value === null ? '' : String(edit.value))) throw new Error('XLSX_EDIT_VERIFICATION_FAILED')
  return edited
}

export async function editDocumentBytes(bytes: Buffer, mime: string, edit: DocumentEdit): Promise<Buffer> {
  if (edit.type === 'xlsx.setCell' && mime === XLSX) return setXlsxCell(bytes, edit)
  if (edit.type === 'pdf.replaceWord' && mime === 'application/pdf') return replacePdfWord(bytes, edit.find, edit.replace)
  if (edit.type !== 'docx.fillTemplate' || mime !== DOCX) throw new Error('DOCUMENT_EDIT_FORMAT_MISMATCH')
  const extraction = await extractTextFromBytes({ bytes, mime, jobType: 'text_extract' })
  if (extraction.status === 'failed') throw new Error('DOCUMENT_ARCHIVE_INVALID')
  if (!edit.values || typeof edit.values !== 'object' || Array.isArray(edit.values) || Object.values(edit.values).some(value => !['string', 'number', 'boolean'].includes(typeof value))) throw new Error('DOCUMENT_TEMPLATE_VALUES_INVALID')
  const template = new Docxtemplater(new PizZip(bytes), { paragraphLoop: true, linebreaks: true, nullGetter: () => { throw new Error('DOCUMENT_TEMPLATE_VALUE_MISSING') } })
  template.render(edit.values)
  return template.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' }) as Buffer
}

/** Uses only authenticated, owner-scoped artifacts; guest arguments never carry a principal. */
export function createPlaygroundDocumentEditService(request: FastifyRequest, runId: string) {
  const tenantId = request.tenantId, userId = request.user?.id
  const member = request.tenantMemberships?.find(entry => entry.tenant_id === tenantId)
  if (!tenantId || !userId || !member) throw new Error('DOCUMENT_PRINCIPAL_REQUIRED')
  const principal = { tenantId, userId, tenantRole: member.role === 'platform_admin' ? 'user' : member.role, isPlatformAdmin: false }
  const reader = createPlaygroundDocumentReader(request)
  let call = 0
  return async (_name: string, input: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { complete: true, rejected: [{ reason: 'DOCUMENT_ARGUMENTS_INVALID' }] }
    const args = input as Record<string, unknown>, edit = args.edit as DocumentEdit
    if ((!args.artifactRef && !args.assetRef) || !edit || typeof edit !== 'object') return { complete: true, rejected: [{ reason: 'DOCUMENT_ARGUMENTS_INVALID' }] }
    const number = ++call
    return runWithDatabaseTenantContext(principal, async () => {
      const ctx = { tenant_id: tenantId, owner_user_id: userId }
      if (typeof args.assetRef === 'string' && edit.type === 'xlsx.setCell' && !args.artifactRef) {
        if (!/^(?:asset:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.assetRef)) return { complete: true, rejected: [{ reason: 'XLSX_ASSET_REF_INVALID' }] }
        let source
        try {
          source = await reader.read({ assetRef: args.assetRef }, [XLSX], signal)
          await editDocumentBytes(source.bytes, source.mime, edit)
          await reader.authorize({ assetRef: args.assetRef, versionId: source.assetVersionId }, [XLSX], signal)
        } catch (error) {
          return { complete: true, rejected: [{ reason: error instanceof Error ? error.message : 'DOCUMENT_EDIT_FAILED' }] }
        }
        signal.throwIfAborted()
        const receipt = await canonicalArtifactService.createWithFirstRevision({ type: 'document',
          title: (source.filename || 'Spreadsheet').slice(0, 500), source_kind: 'agent_created', source_schema_version: 1,
          source: { schema: 'document.edit.v1', source_asset: `asset:${source.assetId}@${source.assetVersionId}`, source_sha256: createHash('sha256').update(source.bytes).digest('hex'), edit },
          outputs: ['xlsx'], idempotency_key: `playground-doc-edit:${runId}:${number}` }, ctx)
        return { ...receipt, complete: true, rejected: [], limitations: ['Formula values are not recalculated by this edit.'] }
      }
      if (typeof args.artifactRef !== 'string' || args.assetRef) return { complete: true, rejected: [{ reason: 'DOCUMENT_ARGUMENTS_INVALID' }] }
      const artifact = await canonicalArtifactService.resolve(args.artifactRef as string, ctx)
      const format = edit.type === 'docx.fillTemplate' ? 'docx' : edit.type === 'pdf.replaceWord' ? 'pdf' : edit.type === 'xlsx.setCell' ? 'xlsx' : null
      if (!format) return { complete: true, rejected: [{ reason: 'DOCUMENT_EDIT_UNSUPPORTED' }] }
      const output = artifact.current_revision.outputs.find(slot => slot.format === format && slot.role === 'primary' && slot.state === 'ready')
      if (!output?.mime || !output.asset_version_id) return { complete: true, rejected: [{ reason: 'DOCUMENT_OUTPUT_UNAVAILABLE' }] }
      const target = { assetRef: artifact.public_id, versionId: output.asset_version_id }
      try {
        const source = await reader.read(target, [output.mime], signal)
        await editDocumentBytes(source.bytes, source.mime, edit)
        await reader.authorize(target, [output.mime], signal)
      } catch (error) {
        return { complete: true, rejected: [{ reason: error instanceof Error ? error.message : 'DOCUMENT_EDIT_FAILED' }] }
      }
      signal.throwIfAborted()
      const receipt = await canonicalArtifactService.appendRevision(artifact.public_id,
        { schema: 'document.edit.v1', source_revision: artifact.current_revision.id, source_output: output.id, edit },
        'agent_created', 1, ctx, { outputs: [format], expected_revision_ref: artifact.current_revision.id,
          idempotency_key: `playground-doc-edit:${runId}:${number}`, enqueue_render: true })
      return { ...receipt, complete: true, rejected: [], ...(format === 'xlsx' ? { limitations: ['Formula values are not recalculated by this edit.'] } : {}) }
    })
  }
}
