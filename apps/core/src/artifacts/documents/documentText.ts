import { randomUUID } from 'node:crypto'
import { extractTextFromBytes, resolveAssetTextExtractionSupport } from '../../services/assetTextExtraction'
import { createPlaygroundDocumentReader, type DocumentAccess, type PlaygroundDocumentReadOptions } from './tableService'

const documentMimes = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']

/** Cursors are private to the authenticated Playground run and refer to its immutable extraction. */
export function createPlaygroundDocumentTextService(request: DocumentAccess, options?: PlaygroundDocumentReadOptions) {
  const reader = createPlaygroundDocumentReader(request, options)
  const pages = new Map<string, { target: { assetRef: string; versionId: string }; parts: Array<{ text: string; pageNumber: number | null; sheetName: string | null }>; offset: number; index: number; coverage: { complete: boolean; total: number | null; limitations: string[] } }>()
  return async (_name: string, value: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DOCUMENT_ARGUMENTS_INVALID')
    const args = value as Record<string, unknown>
    if (typeof args.assetRef !== 'string' || !args.assetRef) throw new Error('DOCUMENT_ASSET_REF_REQUIRED')
    let state: NonNullable<ReturnType<typeof pages.get>>
    if (args.cursor !== undefined && args.cursor !== null) {
      if (typeof args.cursor !== 'string') throw new Error('DOCUMENT_CURSOR_INVALID')
      const saved = pages.get(args.cursor)
      if (!saved || saved.target.assetRef !== args.assetRef) throw new Error('DOCUMENT_CURSOR_INVALID')
      state = saved
    } else {
      const asset = await reader.read({ assetRef: args.assetRef }, documentMimes, signal)
      signal.throwIfAborted()
      const support = resolveAssetTextExtractionSupport({ mime: asset.mime, filename: asset.filename })
      if (!support.format || !['pdf', 'docx', 'xlsx'].includes(support.format)) throw new Error('DOCUMENT_FORMAT_UNSUPPORTED')
      const extracted = await extractTextFromBytes({ bytes: asset.bytes, mime: asset.mime, filename: asset.filename,
        jobType: 'text_extract', signal })
      signal.throwIfAborted()
      const limitations = [...extracted.warnings, ...extracted.errors]
      if (support.format === 'docx') limitations.push('DOCX page boundaries and page count are unavailable from the existing reader.')
      if (support.format === 'pdf') limitations.push('PDF text layer only; text present only in images is not included.')
      const parts = extracted.segments?.length ? extracted.segments.map(segment => ({ text: segment.text, pageNumber: segment.pageNumber ?? null, sheetName: segment.sheetName ?? null })) : [{ text: extracted.text, pageNumber: null, sheetName: null }]
      state = { target: { assetRef: args.assetRef, versionId: asset.assetVersionId }, parts, offset: 0, index: 0, coverage: {
        complete: ['complete', 'complete_for_request'].includes(String(extracted.metadata.coverage_status)) && extracted.errors.length === 0,
        total: support.format === 'xlsx' ? parts.length : extracted.pageCount, limitations } }
    }
    await reader.authorize(state.target, documentMimes, signal)
    const part = state.parts[state.index]
    let end = Math.min(part.text.length, state.offset + 16000)
    if (end < part.text.length && end > state.offset && /[\uD800-\uDBFF]/.test(part.text[end - 1])) end--
    const text = part.text.slice(state.offset, end)
    const index = end === part.text.length ? state.index + 1 : state.index
    const offset = index === state.index ? end : 0
    let nextCursor: string | null = null
    if (index < state.parts.length) {
      nextCursor = randomUUID()
      pages.set(nextCursor, { ...state, index, offset })
    }
    return { text, assetVersionId: state.target.versionId, pageNumber: part.pageNumber, sheetName: part.sheetName, nextCursor,
      complete: nextCursor === null && state.coverage.complete, coverage: state.coverage, source: { limitations: state.coverage.limitations } }
  }
}
