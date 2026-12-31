import { assetTextFailure } from './assetTextFailure'
import { isAfterBackgroundProcessingCutoff, type ProcessingCutoffSkip } from '../workers/processingCutoff'
import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, posix } from 'path'
import { promisify, TextDecoder } from 'util'
import type { ReadDocumentImageInput } from './document-ocr/imagePageRead'
import { assertTesseractLanguages, readTesseractPage, OCR_PAGE_ALGORITHM, OCR_PAGE_RENDER_DPI, type OcrPage } from './document-ocr/tesseract'
import { XMLParser } from 'fast-xml-parser'
import { decodeNonUtf8 } from './textEncoding'
import { formatXlsxNumber, parseXlsxCellFormats, temporalFormats, type XlsxCellFormats } from './xlsxCellFormats'
import { renderXlsxWorksheet } from './xlsxSheetText'
import { collectSpreadsheetText, positiveInteger, scalarSpreadsheetValue, toArray } from './xlsxXml'
import { parseDocument as parseYamlDocument } from 'yaml'
import { convertNativePresentationPdf, MAX_NATIVE_PRESENTATION_BYTES, type NativePresentationOfficeFormat } from '../artifacts/render/nativePresentationPdf'
import type {
  AssetProcessingJobType,
  AssetTextExtractionAttemptStatus,
  AssetTextExtractionQualityState,
  AssetTextSource,
} from '../config/database'

const execFileAsync = promisify(execFile)

const MAX_EXTRACTED_TEXT_CHARS = 2_000_000
export const MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES = 20 * 1024 * 1024
export const MAX_DOCUMENT_EXTRACTION_INPUT_BYTES = 50 * 1024 * 1024
const PDF_NATIVE_WEAK_CHAR_THRESHOLD = 80
const OCR_WEAK_CHAR_THRESHOLD = 20
const COMMAND_TIMEOUT_MS = 120_000
const COMMAND_MAX_BUFFER = 16 * 1024 * 1024
const XLSX_MAX_ENTRIES = 10_000
const XLSX_MAX_WORKSHEETS = 250
const XLSX_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const XLSX_MAX_ENTRY_BYTES = 32 * 1024 * 1024
export const ASSET_TEXT_FALLBACK_SEGMENT_SIZE = 50_000
export const ASSET_TEXT_FALLBACK_SEGMENT_OVERLAP = 2_000
export const ASSET_TEXT_SEGMENT_ALGORITHM_VERSION = 'asset_text.segment.v2'

export interface ExtractionCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  signal: string | null
  errorMessage: string | null
}

export type ExtractionCommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; maxBuffer?: number }
) => Promise<ExtractionCommandResult>

export interface AssetTextExtractionInput {
  bytes: Buffer
  mime: string
  filename?: string | null
  jobType: AssetProcessingJobType
  payload?: Record<string, any>
  commandRunner?: ExtractionCommandRunner
  /** Trusted caller resolves the tenant's existing loopback service setting; never job/model payload. */
  presentationServiceUrl?: string
  /** Trusted read caller explicitly requests the shared native-PDF then local-OCR fallback. */
  localOcrFallback?: boolean
  signal?: AbortSignal
  /** Trusted canonical version checkpoint, never accepted from the job/model payload. */
  ocrCheckpoint?: OcrPage[]
  onOcrProgress?: (result: AssetTextExtractionResult) => Promise<void>
  /** Trusted background caller resolves stored parent-mail provenance, never job/model payload. */
  imageModelCutoff?: ProcessingCutoffSkip
  readImagePage?: (input: ReadDocumentImageInput) => Promise<{ text: string; metadata: Record<string, unknown> }>
}

export type SupportedAssetTextFormat =
  | 'pdf'
  | NativePresentationOfficeFormat
  | 'jpeg'
  | 'png'
  | 'heic'
  | 'webp'
  | 'docx'
  | 'xlsx'
  | 'txt'
  | 'markdown'
  | 'json'
  | 'jsonl'
  | 'csv'
  | 'tsv'
  | 'xml'
  | 'yaml'
  | 'rtf'
  | 'log'
  | 'html'
  | 'eml'
  | 'ics'

export interface AssetTextExtractionSupport {
  supported: boolean
  format: SupportedAssetTextFormat | null
  source: AssetTextSource
  nativeExtraction: boolean
  ocrSupported: boolean
  maxInputBytes: number
  reason: string | null
  detection: 'mime' | 'extension_fallback' | 'none'
  mimeFormat: SupportedAssetTextFormat | null
  extensionFormat: SupportedAssetTextFormat | null
  formatMismatch: boolean
  warnings: string[]
}

export interface AssetTextUploadValidation {
  valid: boolean
  reason: string | null
}

export interface AssetTextExtractionJobRequest {
  type: Extract<AssetProcessingJobType, 'text_extract' | 'ocr'>
  priority: number
  payload: Record<string, unknown>
}

export interface AssetTextExtractionResult {
  text: string
  normalizedText: string
  source: AssetTextSource
  status: AssetTextExtractionAttemptStatus
  qualityState: AssetTextExtractionQualityState
  charCount: number
  normalizedCharCount: number
  pageCount: number | null
  confidence: number | null
  warnings: string[]
  errors: string[]
  metadata: Record<string, any>
  segments?: AssetTextExtractionSegment[]
}

export interface AssetTextExtractionSegment {
  kind: string
  text: string
  charStart: number
  charEnd: number
  pageNumber?: number | null
  sheetName?: string | null
  rowStart?: number | null
  rowEnd?: number | null
  metadata?: Record<string, any>
}

export function buildOverlappingAssetTextSegments(
  text: string,
  input: {
    source: AssetTextSource
    segmentSize?: number
    overlap?: number
  }
): AssetTextExtractionSegment[] {
  if (text.length === 0) return []
  const requestedSize = Number(input.segmentSize ?? ASSET_TEXT_FALLBACK_SEGMENT_SIZE)
  const segmentSize = Number.isFinite(requestedSize)
    ? Math.max(2, Math.trunc(requestedSize))
    : ASSET_TEXT_FALLBACK_SEGMENT_SIZE
  const requestedOverlap = Number(input.overlap ?? ASSET_TEXT_FALLBACK_SEGMENT_OVERLAP)
  const overlap = Math.max(
    1,
    Math.min(
      Number.isFinite(requestedOverlap)
        ? Math.trunc(requestedOverlap)
        : ASSET_TEXT_FALLBACK_SEGMENT_OVERLAP,
      segmentSize - 1
    )
  )
  const step = segmentSize - overlap
  const segments: AssetTextExtractionSegment[] = []
  for (let start = 0; start < text.length; start += step) {
    const end = Math.min(start + segmentSize, text.length)
    segments.push({
      kind: input.source === 'ocr' ? 'document_page_text' : 'text',
      text: text.slice(start, end),
      charStart: start,
      charEnd: end,
    })
    if (end === text.length) break
  }
  return segments
}

export interface CanonicalAssetTextSnapshot {
  textPlain: string
  textSource: AssetTextSource
  confidence: number | null
  coverageStatus?: string | null
  readInChat?: boolean
}

export function normalizeExtractedText(text: string, maxChars = MAX_EXTRACTED_TEXT_CHARS): string {
  return text.split('\u0000').join(' ').replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

export function normalizedTextCharCount(text: string | null | undefined): number {
  return normalizeExtractedText(text || '').length
}

export function resolveAssetTextExtractionSupport(input: {
  mime?: string | null
  filename?: string | null
}): AssetTextExtractionSupport {
  const mime = normalizeMime(input.mime)
  const extension = fileExtension(input.filename)
  const mimeResolution = resolveMimeFormat(mime)
  const extensionFormat = resolveExtensionFormat(extension)
  const canUseExtension = mimeResolution.generic || !mimeResolution.recognized
  // Upload sniffing identifies an OOXML presentation container, not its slideshow/template
  // subtype. A compatible declared extension preserves that subtype without overriding a
  // conflicting file family or any explicit non-presentation MIME.
  const presentationExtension =
    (mimeResolution.format === 'ppt' && extensionFormat === 'pps') ||
    (mimeResolution.format === 'pptx' && (extensionFormat === 'ppsx' || extensionFormat === 'potx'))
      ? extensionFormat : null
  const format =
    presentationExtension ?? mimeResolution.format ??
    (canUseExtension ? (extensionFormat ?? (mime.startsWith('text/') ? 'txt' : null)) : null)
  const detection =
    mimeResolution.format || (format === 'txt' && !extensionFormat && mime.startsWith('text/'))
      ? 'mime'
      : format
        ? 'extension_fallback'
        : 'none'
  const formatMismatch = Boolean(
    extensionFormat &&
    ((mimeResolution.format && mimeResolution.format !== extensionFormat) ||
      (mimeResolution.recognized && !mimeResolution.generic && !mimeResolution.format))
  )
  const warnings = !formatMismatch
    ? []
    : mimeResolution.format
      ? [`mime_extension_format_mismatch:${mimeResolution.format}:${extensionFormat}`]
      : [`mime_extension_support_mismatch:${mime || 'unknown'}:${extensionFormat}`]

  if (
    !format ||
    mimeResolution.unsafe ||
    (mimeResolution.recognized && !canUseExtension && !mimeResolution.format)
  ) {
    return {
      supported: false,
      format: null,
      source: 'unknown',
      nativeExtraction: false,
      ocrSupported: false,
      maxInputBytes: MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES,
      reason: mimeResolution.unsafe
        ? `MIME ${mime} is not safe for text extraction.`
        : `No bounded text extractor supports MIME ${mime || 'unknown'} and extension ${extension || 'unknown'}.`,
      detection: 'none',
      mimeFormat: mimeResolution.format,
      extensionFormat,
      formatMismatch,
      warnings,
    }
  }

  return {
    supported: true,
    format,
    source: sourceForFormat(format),
    nativeExtraction: !isDocumentImageFormat(format),
    ocrSupported: format === 'pdf' || isPresentationFormat(format) || isDocumentImageFormat(format),
    maxInputBytes: isPresentationFormat(format) ? MAX_NATIVE_PRESENTATION_BYTES
      : format === 'pdf' || format === 'docx' || format === 'xlsx'
        ? MAX_DOCUMENT_EXTRACTION_INPUT_BYTES
        : MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES,
    reason: null,
    detection,
    mimeFormat: mimeResolution.format,
    extensionFormat,
    formatMismatch,
    warnings,
  }
}

export function validateAssetTextUploadBytes(input: {
  bytes: Buffer
  mime?: string | null
  filename?: string | null
}): AssetTextUploadValidation {
  const support = resolveAssetTextExtractionSupport(input)
  if (!support.supported || !support.format) {
    return {
      valid: false,
      reason: support.reason || 'This file does not have a supported text extraction path.',
    }
  }
  if (input.bytes.length > support.maxInputBytes) {
    return {
      valid: false,
      reason: `The file exceeds the ${support.maxInputBytes} byte preparation limit for ${support.format}.`,
    }
  }

  if (support.format && isDocumentImageFormat(support.format)) {
    const bytes = input.bytes
    const valid = support.format === 'jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8
      : support.format === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : support.format === 'webp' ? bytes.subarray(0,4).toString() === 'RIFF' && bytes.subarray(8,12).toString() === 'WEBP'
      : bytes.subarray(4,8).toString() === 'ftyp' && /(?:heic|heix|hevc|hevx|mif1|msf1)/.test(bytes.subarray(8,32).toString('ascii'))
    return { valid, reason: valid ? null : 'The file does not contain the declared document image format.' }
  }
  if (support.format === 'pdf') {
    const headerOffset = input.bytes.subarray(0, 1_024).indexOf(Buffer.from('%PDF-', 'ascii'))
    return headerOffset >= 0
      ? { valid: true, reason: null }
      : { valid: false, reason: 'The file does not contain a valid PDF signature.' }
  }

  if (support.format === 'docx' || support.format === 'xlsx' ||
    support.format === 'pptx' || support.format === 'ppsx' || support.format === 'potx') {
    const signature = input.bytes.subarray(0, 4)
    const isZip =
      signature.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
      signature.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06])) ||
      signature.equals(Buffer.from([0x50, 0x4b, 0x07, 0x08]))
    return isZip
      ? { valid: true, reason: null }
      : {
          valid: false,
          reason: `The file does not contain a valid ${support.format.toUpperCase()} container signature.`,
        }
  }

  if (support.format === 'ppt' || support.format === 'pps') {
    const valid = input.bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
    return { valid, reason: valid ? null : 'Die Präsentation besitzt keine gültige binäre Office-Dateisignatur.' }
  }

  const decoded = decodeText(input.bytes, support.format)
  return decoded.ok
    ? { valid: true, reason: null }
    : {
        valid: false,
        reason: decoded.message,
      }
}

export function buildAssetTextExtractionJobRequests(input: {
  mime?: string | null
  filename?: string | null
}): AssetTextExtractionJobRequest[] {
  const support = resolveAssetTextExtractionSupport(input)
  if (support.supported && support.format && isDocumentImageFormat(support.format)) {
    return [{ type: 'ocr', priority: 70, payload: { languages: ['de', 'en'], coverage_contract: 'prepared_asset_text.v1' } }]
  }
  if (!support.supported || !support.nativeExtraction) return []

  const requests: AssetTextExtractionJobRequest[] = [
    {
      type: 'text_extract',
      priority: 60,
      payload: {
        source: support.source,
        format: support.format,
        coverage_contract: 'prepared_asset_text.v1',
      },
    },
  ]
  if (support.ocrSupported) {
    requests.push({
      type: 'ocr',
      priority: 70,
      payload: {
        languages: ['de', 'en'],
        coverage_contract: 'prepared_asset_text.v1',
      },
    })
  }
  return requests
}

export function shouldRunOcrForCurrentText(
  current: CanonicalAssetTextSnapshot | null,
  payload: Record<string, any> = {}
): boolean {
  if (payload.force === true || payload.force_ocr === true || payload.forceOcr === true) {
    return true
  }

  if (!current) return true
  if (current.readInChat && ['complete', 'complete_for_request'].includes(current.coverageStatus ?? '')) return false
  if (current.textSource === 'ocr' && current.coverageStatus === 'partial') return true
  return normalizedTextCharCount(current.textPlain) < PDF_NATIVE_WEAK_CHAR_THRESHOLD
}

export function shouldPromoteTextAttempt(
  current: CanonicalAssetTextSnapshot | null,
  attempt: AssetTextExtractionResult
): boolean {
  if (attempt.normalizedCharCount <= 0) return false
  if (
    attempt.qualityState === 'completed_empty' ||
    attempt.qualityState === 'failed' ||
    attempt.qualityState === 'skipped'
  ) {
    return false
  }

  if (!current) return true

  const currentCharCount = normalizedTextCharCount(current.textPlain)
  if (currentCharCount <= 0) return true

  const currentQuality = classifyQualityState(current.textSource, currentCharCount)
  const currentRank = qualityRank(currentQuality)
  const attemptRank = qualityRank(attempt.qualityState)

  if (attemptRank > currentRank) return true
  if (attemptRank < currentRank) return false

  if (attempt.source === 'pdf_native' && current.textSource === 'ocr') {
    return attempt.normalizedCharCount >= Math.floor(currentCharCount * 0.8)
  }

  if (attempt.normalizedCharCount > Math.floor(currentCharCount * 1.25)) {
    return true
  }

  return false
}

export function buildSkippedTextExtractionResult(input: {
  source: AssetTextSource
  reason: string
  metadata?: Record<string, any>
}): AssetTextExtractionResult {
  return {
    text: '',
    normalizedText: '',
    source: input.source,
    status: 'skipped',
    qualityState: 'skipped',
    charCount: 0,
    normalizedCharCount: 0,
    pageCount: null,
    confidence: null,
    warnings: [input.reason],
    errors: [],
    metadata: {
      ...(input.metadata ?? {}),
      coverage_status: input.metadata?.coverage_status ?? 'not_started',
    },
  }
}

export async function extractTextFromBytes(
  input: AssetTextExtractionInput
): Promise<AssetTextExtractionResult> {
  input.signal?.throwIfAborted()
  const mime = normalizeMime(input.mime)
  const support = resolveAssetTextExtractionSupport({
    mime,
    filename: input.filename,
  })
  const source = input.jobType === 'ocr' ? 'ocr' : support.source
  const commandRunner = input.commandRunner ?? runLocalCommand

  if (!support.supported) {
    return buildFailedExtractionResult({
      source,
      pageCount: null,
      warnings: [],
      errors: [support.reason ?? 'Unsupported text extraction format.'],
      metadata: {
        mime,
        filename: input.filename ?? null,
        extraction_mode: 'unsupported',
        failure_code: 'UNSUPPORTED_FORMAT',
        coverage_status: 'failed',
      },
    })
  }

  if (input.bytes.byteLength > support.maxInputBytes) {
    return buildFailedExtractionResult({
      source,
      pageCount: null,
      warnings: [],
      errors: [
        `Extraction input exceeds the bounded ${support.maxInputBytes} byte limit for ${support.format}.`,
      ],
      metadata: {
        mime,
        filename: input.filename ?? null,
        format: support.format,
        input_bytes: input.bytes.byteLength,
        max_input_bytes: support.maxInputBytes,
        failure_code: 'INPUT_TOO_LARGE',
        coverage_status: 'failed',
      },
    })
  }

  if (input.jobType === 'ocr' && !support.ocrSupported) {
    return buildFailedExtractionResult({
      source: 'ocr',
      pageCount: null,
      warnings: [],
      errors: [`OCR is not supported for ${support.format}; use native text extraction.`],
      metadata: {
        mime,
        filename: input.filename ?? null,
        format: support.format,
        failure_code: 'UNSUPPORTED_EXTRACTION_MODE',
        coverage_status: 'failed',
      },
    })
  }

  if (support.format && isPresentationFormat(support.format)) {
    return withDetectionMetadata(await extractPresentationText(input, support.format, commandRunner), support)
  }

  if (support.format && isDocumentImageFormat(support.format)) {
    return withDetectionMetadata(await extractImageOcrText(input, support.format, commandRunner), support)
  }

  if (support.format && isSafeTextFormat(support.format)) {
    return extractSafeText(input.bytes, mime, support.format, support.source, support)
  }

  if (support.format === 'pdf' && input.localOcrFallback === true) {
    return withDetectionMetadata(await extractPdfTextWithLocalOcrFallback(input, input.bytes, commandRunner), support)
  }

  if (support.format === 'pdf' && input.jobType === 'ocr') {
    return withDetectionMetadata(
      await extractPdfOcrText(input.bytes, input.payload ?? {}, commandRunner, input.ocrCheckpoint, input.onOcrProgress, input.signal),
      support
    )
  }

  if (support.format === 'pdf') {
    return withDetectionMetadata(await extractPdfNativeText(input.bytes, commandRunner), support)
  }

  if (support.format === 'docx') {
    return withDetectionMetadata(await extractDocxText(input.bytes, commandRunner), support)
  }

  if (support.format === 'xlsx') {
    return withDetectionMetadata(await extractXlsxText(input.bytes, commandRunner), support)
  }

  return buildFailedExtractionResult({
    source,
    pageCount: null,
    warnings: [],
    errors: ['No bounded extraction implementation is available for this format.'],
    metadata: {
      mime,
      filename: input.filename ?? null,
      format: support.format,
      failure_code: 'UNSUPPORTED_FORMAT',
      coverage_status: 'failed',
    },
  })
}

function isPresentationFormat(format: SupportedAssetTextFormat): format is NativePresentationOfficeFormat {
  return ['ppt', 'pptx', 'pps', 'ppsx', 'potx'].includes(format)
}

/** Uploaded presentations share the existing local Office conversion and PDF readers. The
 * canonical caller retains the original asset/version identity and owns all persistence. */
async function extractPresentationText(
  input: AssetTextExtractionInput,
  format: NativePresentationOfficeFormat,
  commandRunner: ExtractionCommandRunner
): Promise<AssetTextExtractionResult> {
  const provenance = {
    original_format: format, converted_format: 'pdf',
    conversion_engine: 'local-gotenberg-libreoffice',
    source_provenance: 'uploaded_presentation_pdf_conversion',
  }
  if (!input.presentationServiceUrl) return buildFailedExtractionResult({
    source: input.jobType === 'ocr' ? 'ocr' : 'pdf_native', pageCount: null, warnings: [],
    errors: ['Für diese Präsentation ist kein autorisierter lokaler PDF-Konvertierungsdienst angegeben.'],
    metadata: { ...provenance, coverage_status: 'failed', failure_code: 'PRESENTATION_CONVERTER_UNAVAILABLE' },
  })
  let pdf: Buffer
  try {
    pdf = await convertNativePresentationPdf(input.bytes, input.presentationServiceUrl, input.signal, format)
  } catch {
    input.signal?.throwIfAborted()
    return buildFailedExtractionResult({
      source: input.jobType === 'ocr' ? 'ocr' : 'pdf_native', pageCount: null, warnings: [],
      errors: ['Die Präsentation konnte vom lokalen Konvertierungsdienst nicht als PDF gelesen werden; ihr Inhalt bleibt ungelesen.'],
      metadata: { ...provenance, coverage_status: 'failed', failure_code: 'PRESENTATION_PDF_CONVERSION_FAILED' },
    })
  }
  input.signal?.throwIfAborted()
  const attachProvenance = (result: AssetTextExtractionResult): AssetTextExtractionResult => {
    const warnings = [...new Set([...result.warnings,
      'Die Lesung bezieht sich auf die konvertierten PDF-Seiten; nicht sichtbare Präsentationsnotizen wurden nicht gelesen.',
      ...(result.source === 'pdf_native' ? ['Gelesen wurde die PDF-Textebene; Text ausschließlich in Bildern wurde damit nicht erkannt.'] : []),
    ])]
    return { ...result, warnings, metadata: { ...result.metadata, ...provenance,
      coverage_scope: result.source === 'pdf_native' ? 'converted_pdf_text_layer' : 'converted_pdf_pages',
      ...(result.source === 'pdf_native' ? { visual_content_unread: true } : {}),
      warnings,
    } }
  }
  const progress = input.onOcrProgress ? async (result: AssetTextExtractionResult) => {
    input.signal?.throwIfAborted()
    await input.onOcrProgress!(attachProvenance(result))
  } : undefined
  return attachProvenance(await extractPdfTextWithLocalOcrFallback(
    { ...input, onOcrProgress: progress }, pdf, commandRunner))
}

/** The same fallback serves uploaded PDFs and converted presentations. Original PDFs retain
 * their previous dispatch unless the trusted caller explicitly enables localOcrFallback. */
async function extractPdfTextWithLocalOcrFallback(
  input: AssetTextExtractionInput,
  pdf: Buffer,
  commandRunner: ExtractionCommandRunner
): Promise<AssetTextExtractionResult> {
  // An explicit OCR request keeps its meaning; ordinary text extraction tries native PDF first.
  const native = input.jobType === 'ocr' ? null : await extractPdfNativeText(pdf, commandRunner)
  input.signal?.throwIfAborted()
  if (native && native.normalizedCharCount > 0 && native.qualityState === 'usable' &&
      Number.isSafeInteger(native.pageCount) && Number(native.pageCount) > 0 && ['complete', 'complete_for_request'].includes(String(native.metadata.coverage_status))) {
    const warnings = [...new Set([...native.warnings,
      'Gelesen wurde die PDF-Textebene; Text ausschließlich in Bildern wurde damit nicht erkannt.'])]
    return { ...native, warnings, metadata: { ...native.metadata, warnings,
      coverage_scope: 'pdf_text_layer', visual_content_unread: true } }
  }
  const ocr = await extractPdfOcrText(pdf, input.payload ?? {}, commandRunner,
    input.ocrCheckpoint, input.onOcrProgress, input.signal)
  input.signal?.throwIfAborted()
  if (!native?.text.trim()) return { ...ocr, metadata: { ...ocr.metadata, warnings: ocr.warnings } }
  if (!ocr.text.trim()) {
    const warnings = [...native.warnings, ...ocr.warnings,
      'Der native PDF-Text ist nur ein unvollständiger Auszug; die zusätzliche Texterkennung lieferte keinen lesbaren Text.']
    return { ...native, warnings, errors: [...native.errors, ...ocr.errors],
      metadata: { ...native.metadata, coverage_status: 'partial', warnings,
        native_reading: { status: native.status, coverage_status: native.metadata.coverage_status },
        ocr_reading: { status: ocr.status, coverage_status: ocr.metadata.coverage_status, errors: ocr.errors } },
    }
  }
  // Retain both literal readings when the native result was incomplete. Choosing between their
  // meanings belongs to the model; this mechanical reader never drops a nonempty source reading.
  const joined = joinStructuredSegments([
    { kind: 'document_native_text', text: `PDF-Text (unvollständiger Auszug):\n${native.text}`,
      metadata: { reading: 'pdf_native', coverage_status: native.metadata.coverage_status } },
    ...(ocr.segments?.length ? ocr.segments.map((segment, index) => ({
      kind: segment.kind, text: `${index === 0 ? 'Texterkennung:\n' : ''}${segment.text}`,
      pageNumber: segment.pageNumber, metadata: { ...segment.metadata, reading: 'ocr' },
    })) : [{ kind: 'document_page_text', text: `Texterkennung:\n${ocr.text}`,
      metadata: { reading: 'ocr' } }]),
  ], '\n\n')
  const warnings = [...new Set([...native.warnings, ...ocr.warnings])]
  return buildExtractionResult({
    source: ocr.source, rawText: joined.text, maxNormalizedChars: Infinity,
    pageCount: ocr.pageCount, confidence: ocr.confidence, statusOverride: ocr.status,
    errors: ocr.errors, segments: joined.segments, warnings,
    metadata: { ...ocr.metadata, warnings,
      native_reading: { status: native.status, coverage_status: native.metadata.coverage_status,
        page_count: native.pageCount, warnings: native.warnings, errors: native.errors } },
  })
}

// Raise the number of a format when it is read differently from now on, also when the prompts of a photo change. A text
// that was read before is then not taken over for another copy of the file. What is stored stays as it is.
const READING_VERSIONS: Partial<Record<SupportedAssetTextFormat, number>> = { docx: 2, xlsx: 2 }
export const readingVersion = (format: SupportedAssetTextFormat) => READING_VERSIONS[format] ?? 1

function withDetectionMetadata(
  result: AssetTextExtractionResult,
  support: AssetTextExtractionSupport
): AssetTextExtractionResult {
  return {
    ...result,
    warnings: Array.from(new Set([...result.warnings, ...support.warnings])),
    metadata: {
      ...result.metadata,
      detection: support.detection,
      mime_format: support.mimeFormat,
      extension_format: support.extensionFormat,
      format_mismatch: support.formatMismatch,
      reading_version: support.format ? readingVersion(support.format) : null,
    },
  }
}

async function extractDocxText(
  bytes: Buffer,
  commandRunner: ExtractionCommandRunner
): Promise<AssetTextExtractionResult> {
  const tempDir = await mkdtemp(join(tmpdir(), 'sara-docx-'))
  const inputPath = join(tempDir, `${randomUUID()}.docx`)
  const warnings: string[] = []
  const errors: string[] = []

  try {
    await writeFile(inputPath, bytes)
    const listing = await commandRunner('unzip', ['-Z1', inputPath], {
      timeoutMs: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    if (listing.stderr.trim()) warnings.push(sanitizeDiagnostic(listing.stderr))
    if (!listing.ok) {
      if (listing.errorMessage) errors.push(listing.errorMessage)
      return buildFailedExtractionResult({
        source: 'docx',
        pageCount: null,
        warnings,
        errors,
        metadata: {
          engine: 'unzip',
          extraction_mode: 'docx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }

    const entries = listing.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean)
    if (!entries.includes('word/document.xml')) {
      return buildFailedExtractionResult({
        source: 'docx',
        pageCount: null,
        warnings,
        errors: ['DOCX package does not contain word/document.xml.'],
        metadata: {
          engine: 'unzip',
          extraction_mode: 'docx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }

    const readableEntries = entries.filter(
      (entry) =>
        entry === 'word/document.xml' ||
        /^word\/(header|footer)\d+\.xml$/i.test(entry) ||
        entry === 'word/comments.xml' ||
        entry === 'docProps/core.xml'
    )
    const textParts: string[] = []

    for (const entry of readableEntries) {
      const result = await commandRunner('unzip', ['-p', inputPath, entry], {
        timeoutMs: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      })
      if (result.stderr.trim()) warnings.push(sanitizeDiagnostic(result.stderr))
      if (!result.ok) {
        if (entry === 'word/document.xml') {
          if (result.errorMessage) errors.push(result.errorMessage)
          return buildFailedExtractionResult({
            source: 'docx',
            pageCount: null,
            warnings,
            errors,
            metadata: {
              engine: 'unzip',
              extraction_mode: 'docx_xml',
              failed_entry: entry,
              failure_code: 'CORRUPT_DOCUMENT',
              coverage_status: 'failed',
            },
          })
        }
        warnings.push(`docx_optional_entry_unreadable:${entry}`)
        continue
      }
      const text = extractWordprocessingXmlText(result.stdout)
      textParts.push(entry === 'docProps/core.xml' ? 'File properties, not part of the text: ' + text.replace(/\s+/g, ' ').trim() : text)
    }

    const text = textParts.join('\n')

    return buildExtractionResult({
      source: 'docx',
      rawText: text,
      pageCount: null,
      confidence: text.trim() ? 0.82 : null,
      warnings,
      errors,
      metadata: {
        engine: 'unzip',
        extraction_mode: 'docx_xml',
        extracted_entries: readableEntries.length,
      },
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function extractXlsxText(
  bytes: Buffer,
  commandRunner: ExtractionCommandRunner,
  rowSink?: Array<{ name: string; rows: string[][] }>,
  readableDates = false
): Promise<AssetTextExtractionResult> {
  const tempDir = await mkdtemp(join(tmpdir(), 'sara-xlsx-'))
  const inputPath = join(tempDir, `${randomUUID()}.xlsx`)
  const warnings: string[] = []
  const errors: string[] = []

  try {
    await writeFile(inputPath, bytes)
    const archive = await inspectZipArchive(inputPath, commandRunner)
    warnings.push(...archive.warnings)
    if (!archive.ok) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: archive.errors,
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: archive.failureCode,
          coverage_status: 'failed',
        },
      })
    }

    const requiredEntries = ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']
    const missingEntry = requiredEntries.find((entry) => !archive.entries.has(entry))
    if (missingEntry) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: [`XLSX package does not contain ${missingEntry}.`],
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }

    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      removeNSPrefix: true,
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: false,
    })
    const workbookXml = await readZipEntry(
      inputPath,
      'xl/workbook.xml',
      archive.entries,
      commandRunner
    )
    const relationshipXml = await readZipEntry(
      inputPath,
      'xl/_rels/workbook.xml.rels',
      archive.entries,
      commandRunner
    )
    if (!workbookXml.ok || !relationshipXml.ok) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: [
          ...(workbookXml.ok ? [] : [workbookXml.error]),
          ...(relationshipXml.ok ? [] : [relationshipXml.error]),
        ],
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }

    const sharedStrings = archive.entries.has('xl/sharedStrings.xml')
      ? await loadXlsxSharedStrings(inputPath, archive.entries, commandRunner, parser)
      : []
    let cellFormats: XlsxCellFormats | null = null
    if (archive.entries.has('xl/styles.xml')) {
      const stylesXml = await readZipEntry(inputPath, 'xl/styles.xml', archive.entries, commandRunner)
      // Styles only make numbers readable: a defective one must not cost the content.
      try {
        if (!stylesXml.ok) throw new Error(stylesXml.error)
        cellFormats = parseXlsxCellFormats(parser.parse(stylesXml.text), parser.parse(workbookXml.text))
      } catch {
        warnings.push('xlsx_styles_unreadable')
      }
    }
    const relationships = parseXlsxRelationships(parser.parse(relationshipXml.text))
    const sheets = parseXlsxWorkbookSheets(parser.parse(workbookXml.text), relationships)
    if (sheets.length === 0) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: ['XLSX workbook does not contain readable worksheets.'],
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }
    if (sheets.length > XLSX_MAX_WORKSHEETS) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: [`XLSX workbook exceeds the ${XLSX_MAX_WORKSHEETS} worksheet safety limit.`],
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: 'WORKBOOK_TOO_COMPLEX',
          worksheet_count: sheets.length,
          coverage_status: 'failed',
        },
      })
    }

    const renderedSheets: Array<{
      name: string
      text: string
      rowStart: number | null
      rowEnd: number | null
      cellCount: number
    }> = []
    for (const sheet of sheets) {
      if (!archive.entries.has(sheet.entry)) {
        warnings.push(`xlsx_worksheet_missing:${sheet.entry}`)
        continue
      }
      const worksheetXml = await readZipEntry(
        inputPath,
        sheet.entry,
        archive.entries,
        commandRunner
      )
      if (!worksheetXml.ok) {
        warnings.push(`xlsx_worksheet_unreadable:${sheet.entry}`)
        continue
      }
      const parsedSheet = parser.parse(worksheetXml.text)
      if (rowSink) rowSink.push({ name: sheet.name, rows: xlsxWorksheetRows(parsedSheet, sharedStrings, readableDates ? temporalFormats(cellFormats) : null) })
      renderedSheets.push(renderXlsxWorksheet(parsedSheet, sheet.name, sharedStrings, cellFormats))
    }

    if (renderedSheets.length === 0) {
      return buildFailedExtractionResult({
        source: 'xlsx',
        pageCount: null,
        warnings,
        errors: ['No XLSX worksheet could be read safely.'],
        metadata: {
          engine: 'unzip+fast-xml-parser',
          extraction_mode: 'xlsx_xml',
          failure_code: 'CORRUPT_DOCUMENT',
          coverage_status: 'failed',
        },
      })
    }

    const segmented = joinStructuredSegments(
      renderedSheets.map((sheet) => ({
        kind: 'worksheet',
        text: sheet.text,
        sheetName: sheet.name,
        rowStart: sheet.rowStart,
        rowEnd: sheet.rowEnd,
        metadata: { cell_count: sheet.cellCount },
      })),
      '\n\n'
    )
    const workbookSheetCount = toArray(parser.parse(workbookXml.text)?.workbook?.sheets?.sheet).length
    const coverageComplete = renderedSheets.length === sheets.length && (!rowSink || sheets.length === workbookSheetCount)
    if (!coverageComplete) warnings.push('xlsx_partial_worksheet_coverage')

    return buildExtractionResult({
      source: 'xlsx',
      rawText: segmented.text,
      pageCount: null,
      confidence: segmented.text.trim() ? 0.95 : null,
      warnings,
      errors,
      segments: segmented.segments,
      metadata: {
        engine: 'unzip+fast-xml-parser',
        extraction_mode: 'xlsx_xml',
        worksheet_count: sheets.length,
        extracted_worksheets: renderedSheets.length,
        shared_string_count: sharedStrings.length,
        cell_count: renderedSheets.reduce((sum, sheet) => sum + sheet.cellCount, 0),
        coverage_status: coverageComplete ? 'complete_for_request' : 'partial',
      },
    })
  } catch (error) {
    return buildFailedExtractionResult({
      source: 'xlsx',
      pageCount: null,
      warnings,
      errors: [error instanceof Error ? error.message : String(error)],
      metadata: {
        engine: 'unzip+fast-xml-parser',
        extraction_mode: 'xlsx_xml',
        failure_code: 'MALFORMED_WORKBOOK',
        coverage_status: 'failed',
      },
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function inspectZipArchive(
  inputPath: string,
  commandRunner: ExtractionCommandRunner
): Promise<
  | {
      ok: true
      entries: Map<string, number>
      warnings: string[]
    }
  | {
      ok: false
      errors: string[]
      warnings: string[]
      failureCode: 'CORRUPT_DOCUMENT' | 'ARCHIVE_TOO_LARGE' | 'UNSAFE_ARCHIVE_PATH'
    }
> {
  const result = await commandRunner('unzip', ['-l', inputPath], {
    timeoutMs: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const warnings = result.stderr.trim() ? [sanitizeDiagnostic(result.stderr)] : []
  if (!result.ok) {
    return {
      ok: false,
      errors: [result.errorMessage || 'Unable to inspect XLSX archive.'],
      warnings,
      failureCode: 'CORRUPT_DOCUMENT',
    }
  }

  const entries = new Map<string, number>()
  let totalBytes = 0
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+?)\s*$/)
    if (!match) continue
    const size = Number(match[1])
    const entry = match[2]
    if (
      entry.startsWith('/') ||
      entry.includes('\\') ||
      entry.split('/').some((part) => part === '..')
    ) {
      return {
        ok: false,
        errors: [`XLSX archive contains an unsafe path: ${entry}`],
        warnings,
        failureCode: 'UNSAFE_ARCHIVE_PATH',
      }
    }
    if (!Number.isSafeInteger(size) || size < 0 || size > XLSX_MAX_ENTRY_BYTES) {
      return {
        ok: false,
        errors: [`XLSX archive entry exceeds the ${XLSX_MAX_ENTRY_BYTES} byte safety limit.`],
        warnings,
        failureCode: 'ARCHIVE_TOO_LARGE',
      }
    }
    entries.set(entry, size)
    totalBytes += size
  }

  if (
    entries.size === 0 ||
    entries.size > XLSX_MAX_ENTRIES ||
    totalBytes > XLSX_MAX_UNCOMPRESSED_BYTES
  ) {
    return {
      ok: false,
      errors: [
        `XLSX archive exceeds bounded extraction limits (${entries.size} entries, ${totalBytes} uncompressed bytes).`,
      ],
      warnings,
      failureCode: entries.size === 0 ? 'CORRUPT_DOCUMENT' : 'ARCHIVE_TOO_LARGE',
    }
  }
  return { ok: true, entries, warnings }
}

async function readZipEntry(
  inputPath: string,
  entry: string,
  entries: Map<string, number>,
  commandRunner: ExtractionCommandRunner
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const size = entries.get(entry)
  if (size == null) return { ok: false, error: `Archive entry ${entry} was not found.` }
  const result = await commandRunner('unzip', ['-p', inputPath, entry], {
    timeoutMs: 30_000,
    maxBuffer: Math.max(1_024 * 1_024, Math.min(XLSX_MAX_ENTRY_BYTES, size + 1_024)),
  })
  if (!result.ok) {
    return {
      ok: false,
      error: result.errorMessage || `Unable to read archive entry ${entry}.`,
    }
  }
  return { ok: true, text: result.stdout }
}

async function loadXlsxSharedStrings(
  inputPath: string,
  entries: Map<string, number>,
  commandRunner: ExtractionCommandRunner,
  parser: XMLParser
): Promise<string[]> {
  const result = await readZipEntry(inputPath, 'xl/sharedStrings.xml', entries, commandRunner)
  if (!result.ok) throw new Error(result.error)
  const parsed = parser.parse(result.text)
  return toArray(parsed?.sst?.si).map((item) => collectSpreadsheetText(item))
}

function parseXlsxRelationships(parsed: any): Map<string, string> {
  const relationships = new Map<string, string>()
  for (const relationship of toArray(parsed?.Relationships?.Relationship)) {
    const id = String(relationship?.['@_Id'] || '')
    const target = String(relationship?.['@_Target'] || '')
    if (
      !id ||
      !target ||
      String(relationship?.['@_TargetMode'] || '').toLowerCase() === 'external'
    ) {
      continue
    }
    const entry = resolveXlsxRelationshipTarget(target)
    if (!entry) continue
    relationships.set(id, entry)
  }
  return relationships
}

function resolveXlsxRelationshipTarget(target: string): string | null {
  if (!target || target.includes('\\') || target.includes('\0')) return null

  const packagePath = target.startsWith('/')
    ? target.replace(/^\/+/, '')
    : target.startsWith('xl/')
      ? target
      : posix.join('xl', target)
  const normalized = posix.normalize(packagePath)

  if (
    !normalized.startsWith('xl/') ||
    normalized === 'xl' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return null
  }
  return normalized
}

function parseXlsxWorkbookSheets(
  parsed: any,
  relationships: Map<string, string>
): Array<{ name: string; entry: string }> {
  const sheets: Array<{ name: string; entry: string }> = []
  for (const sheet of toArray(parsed?.workbook?.sheets?.sheet)) {
    const name = String(sheet?.['@_name'] || '').trim() || 'Sheet'
    const relationshipId = String(sheet?.['@_id'] || '')
    const entry = relationships.get(relationshipId)
    if (entry) sheets.push({ name, entry })
  }
  return sheets
}

/** Cells are raw stored values; readableDates turns date and time cells (only those) into text. */
export async function readXlsxRows(bytes: Buffer, options: { readableDates?: boolean } = {}): Promise<{ sheets: Array<{ name: string; rows: string[][] }>; complete: boolean; limitations: string[] }> {
  const sheets: Array<{ name: string; rows: string[][] }> = []
  const result = await extractXlsxText(bytes, runLocalCommand, sheets, options.readableDates)
  return { sheets, complete: result.metadata.coverage_status === 'complete_for_request', limitations: [...result.warnings, ...result.errors] }
}

function xlsxWorksheetRows(parsed: any, sharedStrings: string[], dates: XlsxCellFormats | null): string[][] {
  const rows: string[][] = []
  for (const row of toArray(parsed?.worksheet?.sheetData?.row)) {
    const rowIndex = (positiveInteger(row?.['@_r']) ?? rows.length + 1) - 1
    if (rowIndex >= 1048576) throw new Error('XLSX_ROW_LIMIT')
    while (rows.length <= rowIndex) rows.push([])
    let nextColumn = 0
    for (const cell of toArray(row?.c)) {
      const match = /^([A-Za-z]+)[0-9]+$/.exec(String(cell?.['@_r'] || ''))
      const column = match ? [...match[1].toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : nextColumn
      if (column >= 16384) throw new Error('XLSX_COLUMN_LIMIT')
      const raw = scalarSpreadsheetValue(cell?.v)
      const type = String(cell?.['@_t'] || '')
      if (type === 's' && (!/^\d+$/.test(raw) || Number(raw) >= sharedStrings.length)) throw new Error('XLSX_SHARED_STRING_MISSING')
      const value = type === 's' ? sharedStrings[Number(raw)] : type === 'inlineStr' ? collectSpreadsheetText(cell?.is) : type === 'b' ? (raw === '1' ? 'true' : raw === '0' ? 'false' : raw) : type === '' || type === 'n' ? formatXlsxNumber(raw, cell?.['@_s'], dates) : raw
      while (rows[rowIndex].length < column) rows[rowIndex].push('')
      rows[rowIndex][column] = value
      nextColumn = column + 1
    }
  }
  return rows
}

function joinStructuredSegments(
  parts: Array<
    Omit<AssetTextExtractionSegment, 'charStart' | 'charEnd'> & {
      text: string
    }
  >,
  separator: string
): { text: string; segments: AssetTextExtractionSegment[] } {
  let text = ''
  const segments: AssetTextExtractionSegment[] = []
  for (const [index, part] of parts.entries()) {
    const suffix = index < parts.length - 1 ? separator : ''
    const segmentText = `${part.text}${suffix}`
    const charStart = text.length
    text += segmentText
    segments.push({
      ...part,
      text: segmentText,
      charStart,
      charEnd: text.length,
    })
  }
  return { text, segments }
}

// The innermost cell first, so that a table within a cell ends up in the row of that cell.
const WORD_CELL = /<w:tc(?=[\s>])(?:(?!<w:tc[\s>])[\s\S])*?<\/w:tc>/gi
const CELL_END = / \| (?=\s*<\/w:tr>)/gi
const wordCell = (xml: string) => xml.replace(CELL_END, '').split(/<\/w:(?:p|tr)>|<w:br\s*\/>/i)
  .map((part) => part.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ') + ' | '

/** A table row is one line, its cells stand between "|". */
function extractWordprocessingXmlText(xml: string): string {
  let rows = xml
  // One pass per level of nesting. Deeper cells keep their text and only lose the row; a crafted file must not hold the process.
  for (let level = 0; level < 32 && rows.search(WORD_CELL) >= 0; level++) rows = rows.replace(WORD_CELL, wordCell)
  return decodeXmlEntities(
    rows
      .replace(CELL_END, '')
      .replace(/<w:tab\s*\/>/gi, '\t')
      .replace(/<w:br\s*\/>/gi, '\n')
      .replace(/<\/w:(?:p|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
}

async function runLocalCommand(
  command: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {}
): Promise<ExtractionCommandResult> {
  try {
    const result = (await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? COMMAND_MAX_BUFFER,
    })) as { stdout: string; stderr: string }

    return {
      ok: true,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      exitCode: 0,
      signal: null,
      errorMessage: null,
    }
  } catch (error: any) {
    return {
      ok: false,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || ''),
      exitCode: typeof error?.code === 'number' ? error.code : null,
      signal: typeof error?.signal === 'string' ? error.signal : null,
      errorMessage:
        error?.code === 'ENOENT'
          ? `${command} is not installed or not available in PATH`
          : error?.message || `${command} failed`,
    }
  }
}

function extractSafeText(
  bytes: Buffer,
  mime: string,
  format: Exclude<SupportedAssetTextFormat, 'pdf' | 'docx' | 'xlsx'>,
  source: AssetTextSource,
  support: AssetTextExtractionSupport
): AssetTextExtractionResult {
  const decoded = decodeText(bytes, format)
  if (!decoded.ok) {
    return buildFailedExtractionResult({
      source,
      pageCount: null,
      warnings: support.warnings,
      errors: [decoded.message],
      metadata: {
        mime,
        format,
        extraction_mode: 'safe_text',
        failure_code: decoded.failureCode,
        coverage_status: 'failed',
      },
    })
  }

  let text = decoded.text
  // Plain UTF-8 adds nothing; any other encoding is named to the reader.
  const encoding = decoded.encoding === 'utf-8' ? null : decoded.encoding
  const warnings = encoding ? [...support.warnings, `text_encoding:${encoding}`] : support.warnings
  const validationError = validateStructuredText(format, text)
  if (validationError) {
    return buildFailedExtractionResult({
      source,
      pageCount: null,
      warnings,
      errors: [validationError],
      metadata: {
        mime,
        format,
        extraction_mode: 'safe_text',
        failure_code: 'MALFORMED_TEXT_DOCUMENT',
        coverage_status: 'failed',
      },
    })
  }

  if (format === 'html') {
    text = text
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
    text = decodeXmlEntities(text)
  } else if (format === 'xml') {
    text = decodeXmlEntities(text.replace(/<[^>]+>/g, ' '))
  } else if (format === 'rtf') {
    text = extractRtfPlainText(text)
  }

  return buildExtractionResult({
    source,
    rawText: text,
    pageCount: null,
    confidence: 1,
    warnings,
    errors: [],
    metadata: {
      mime,
      format,
      detection: support.detection,
      mime_format: support.mimeFormat,
      extension_format: support.extensionFormat,
      format_mismatch: support.formatMismatch,
      ...(encoding ? { text_encoding: encoding } : {}),
      extraction_mode:
        format === 'html' || format === 'xml'
          ? 'markup_text'
          : format === 'rtf'
            ? 'rtf_text'
            : 'safe_text',
      coverage_status: 'complete_for_request',
    },
  })
}

async function extractPdfNativeText(
  bytes: Buffer,
  commandRunner: ExtractionCommandRunner
): Promise<AssetTextExtractionResult> {
  const tempDir = await mkdtemp(join(tmpdir(), 'sara-pdf-native-'))
  const inputPath = join(tempDir, `${randomUUID()}.pdf`)

  try {
    await writeFile(inputPath, bytes)
    const pageInfo = await readPdfPageCount(inputPath, commandRunner)
    const textResult = await commandRunner('pdftotext', [
      '-layout',
      '-enc',
      'UTF-8',
      inputPath,
      '-',
    ])

    const warnings = [...pageInfo.warnings]
    const errors = [...pageInfo.errors]
    if (textResult.stderr.trim()) warnings.push(sanitizeDiagnostic(textResult.stderr))

    if (!textResult.ok) {
      if (textResult.errorMessage) errors.push(textResult.errorMessage)
      return buildFailedExtractionResult({
        source: 'pdf_native',
        pageCount: pageInfo.pageCount,
        warnings,
        errors,
        metadata: {
          engine: 'poppler',
          command: 'pdftotext',
          exit_code: textResult.exitCode,
          signal: textResult.signal,
        },
      })
    }

    return buildExtractionResult({
      source: 'pdf_native',
      rawText: textResult.stdout,
      pageCount: pageInfo.pageCount,
      confidence: textResult.stdout.trim() ? 0.9 : null,
      warnings,
      errors,
      segments: segmentPdfText(textResult.stdout),
      metadata: {
        engine: 'poppler',
        command: 'pdftotext',
        layout: true,
      },
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

function isDocumentImageFormat(format: SupportedAssetTextFormat): format is 'jpeg' | 'png' | 'heic' | 'webp' {
  return ['jpeg', 'png', 'heic', 'webp'].includes(format)
}

/** Shared assets fail closed if any stored mail occurrence is old or has no usable timestamp. */
export function resolveMailImageModelCutoff(input: {
  isMailAttachment: boolean
  parentTimes: Array<Date | string | null>
  cutoff?: string
}): ProcessingCutoffSkip | undefined {
  if (!input.isMailAttachment || !input.cutoff) return undefined
  const times = input.parentTimes.map(value => value instanceof Date ? value.getTime() :
    typeof value === 'string' ? Date.parse(value) : Number.NaN)
  const missing = !times.length || times.some(value => !Number.isFinite(value))
  if (!missing && times.every(value => isAfterBackgroundProcessingCutoff(value, input.cutoff))) {
    return undefined
  }
  // Validate the root-managed cutoff even when provenance is missing.
  isAfterBackgroundProcessingCutoff(null, input.cutoff)
  return { skipped: true, reason: missing ? 'source_timestamp_unavailable' : 'before_processing_cutoff',
    cutoff: input.cutoff }
}

async function extractImageOcrText(
  input: AssetTextExtractionInput,
  format: 'jpeg' | 'png' | 'heic' | 'webp',
  commandRunner: ExtractionCommandRunner
): Promise<AssetTextExtractionResult> {
  const readImagePage = input.readImagePage
  if (!readImagePage && !input.imageModelCutoff) return buildFailedExtractionResult({ source: 'ocr', pageCount: 1,
    warnings: [], errors: ['Dokumentfotos benötigen beide Lesungen und einen autorisierten Bild-Modell-Aufruf.'],
    metadata: { reading_method: 'B', coverage_status: 'failed', failure_code: 'IMAGE_READER_REQUIRED' } })
  const directory = await mkdtemp(join(tmpdir(), 'sara-image-ocr-'))
  const original = join(directory, `source.${format}`)
  const prepared = join(directory, 'tesseract.png')
  const transport = join(directory, 'original.png')
  const language = normalizeTesseractLanguages(input.payload?.languages)
  try {
    await assertTesseractLanguages(language, commandRunner)
    await writeFile(original, input.bytes)
    const preprocess = await commandRunner('convert', [
      `${original}[0]`, '-auto-orient', '-deskew', '40%', '-contrast', prepared,
    ])
    if (!preprocess.ok) throw assetTextFailure('IMAGE_NOT_READABLE', `Dokumentfoto konnte nicht für OCR aufbereitet werden: ${preprocess.errorMessage ?? preprocess.stderr}`)
    const tesseract = await readTesseractPage(prepared, { pageNumber: 1, language, psm: 6 }, commandRunner)
    if (input.imageModelCutoff) {
      const metadata = { ...tesseract.metadata, engine: 'tesseract', language,
        coverage_status: 'partial', covered_pages: 1, covered_page_numbers: [1], total_pages: 1,
        image_original_unchanged: true, source_format: format, dual_reading_completed: false,
        image_model_skip_reason: input.imageModelCutoff.reason,
        processing_cutoff: input.imageModelCutoff.cutoff }
      const result = buildExtractionResult({ source: 'ocr', rawText: tesseract.text, pageCount: 1,
        confidence: tesseract.metadata.confidence,
        warnings: [input.imageModelCutoff.reason], errors: [],
        segments: [{ kind: 'document_page_text', text: tesseract.text, charStart: 0,
          charEnd: tesseract.text.length, pageNumber: 1, metadata }], metadata })
      await input.onOcrProgress?.(result)
      return result
    }
    let imageBytes = input.bytes
    if (format === 'heic') {
      // Lossless transport decoding only. Unlike the OCR derivative, this gets no deskew/contrast.
      const decoded = await commandRunner('convert', [`${original}[0]`, transport])
      if (!decoded.ok) throw assetTextFailure('IMAGE_NOT_READABLE', 'Das HEIC-Original konnte nicht verlustfrei für das Bild-Modell gelesen werden.')
      imageBytes = await readFile(transport)
    }
    const merged = await readImagePage!({ bytes: imageBytes,
      mime: format === 'heic' ? 'image/png' : `image/${format}`, pageNumber: 1, tesseract })
    const result = buildExtractionResult({ source: 'ocr', rawText: merged.text, pageCount: 1,
      confidence: tesseract.metadata.confidence, warnings: [], errors: [],
      segments: [{ kind: 'document_page_text', text: merged.text, charStart: 0,
        charEnd: merged.text.length, pageNumber: 1,
        metadata: { ...merged.metadata, source_format: format, language } }],
      metadata: { ...merged.metadata, engine: 'tesseract+image-model', language,
        coverage_status: 'complete', covered_pages: 1, covered_page_numbers: [1], total_pages: 1,
        image_original_unchanged: true, source_format: format,
        page_confidence: [{ page: 1, confidence: tesseract.metadata.confidence }],
      },
    })
    await input.onOcrProgress?.(result)
    return result
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function extractPdfOcrText(
  bytes: Buffer,
  payload: Record<string, any>,
  commandRunner: ExtractionCommandRunner,
  checkpoint: OcrPage[] = [],
  onProgress?: (result: AssetTextExtractionResult) => Promise<void>,
  signal?: AbortSignal
): Promise<AssetTextExtractionResult> {
  signal?.throwIfAborted()
  const tempDir = await mkdtemp(join(tmpdir(), 'sara-pdf-ocr-'))
  const inputPath = join(tempDir, 'source.pdf')
  const language = normalizeTesseractLanguages(payload.languages)
  const psm = Number(payload.psm ?? 6)
  const warnings: string[] = []
  const errors: string[] = []
  let totalPages: number | null = null
  const pages = new Map<number, OcrPage>()
  const result = () => {
    const ordered = [...pages.values()].sort((a, b) => a.pageNumber - b.pageNumber)
    const segmented = joinStructuredSegments(ordered.map(page => ({
      kind: 'document_page_text', text: page.text, pageNumber: page.pageNumber,
      metadata: page.metadata,
    })), '\n\n')
    const wordCount = ordered.reduce((sum, page) => sum + page.metadata.word_count, 0)
    const confidenceSum = ordered.reduce((sum, page) => sum + page.metadata.confidence_sum, 0)
    const complete = totalPages !== null && pages.size === totalPages
    return buildExtractionResult({
      source: 'ocr', rawText: segmented.text, pageCount: totalPages,
      confidence: wordCount ? confidenceSum / wordCount : null,
      warnings: complete ? warnings : [...warnings, 'ocr_partial_page_coverage'],
      errors, segments: segmented.segments,
      metadata: {
        engine: 'poppler+tesseract', language, ocr_page_algorithm: OCR_PAGE_ALGORITHM,
        render_dpi: OCR_PAGE_RENDER_DPI, psm,
        coverage_status: complete ? 'complete' : 'partial',
        covered_pages: pages.size, total_pages: totalPages,
        covered_page_numbers: ordered.map(page => page.pageNumber),
        ...(errors.length ? { failure_code: 'OCR_PAGE_FAILED' } : {}),
        next_page: totalPages === null ? null :
          Array.from({ length: totalPages }, (_, index) => index + 1).find(page => !pages.has(page)) ?? null,
        page_confidence: ordered.map(page => ({ page: page.pageNumber,
          confidence: page.metadata.confidence, uncertain_words: page.metadata.uncertain_words.length })),
        uncertain_word_threshold: 0.8, uncertain_word_marker: '⟦word⟧',
        // Exact text is never capped by a page limit; source reads retain normal byte continuation.
        coverage_note: `${pages.size} von ${totalPages ?? '?'} Seiten gelesen.`,
      },
    })
  }
  try {
    await writeFile(inputPath, bytes)
    const info = await readPdfPageCount(inputPath, commandRunner)
    warnings.push(...info.warnings)
    if (!info.pageCount || !Number.isSafeInteger(info.pageCount) || info.pageCount < 1) {
      return buildFailedExtractionResult({ source: 'ocr', pageCount: null, warnings,
        errors: [...info.errors, 'OCR: Die vollständige Seitenzahl konnte nicht bestimmt werden.'],
        metadata: { engine: 'poppler+tesseract', language, coverage_status: 'failed',
          failure_code: info.errors.some(error => /incorrect password/i.test(error))
            ? 'PDF_PASSWORD_REQUIRED' : 'PDF_PAGE_COUNT_UNAVAILABLE' } })
    }
    totalPages = info.pageCount
    try {
      await assertTesseractLanguages(language, commandRunner)
    } catch (error) {
      return buildFailedExtractionResult({ source: 'ocr', pageCount: totalPages, warnings,
        errors: [error instanceof Error ? error.message : String(error)],
        metadata: { engine: 'poppler+tesseract', language, coverage_status: 'failed',
          failure_code: 'OCR_LANGUAGE_UNAVAILABLE' } })
    }
    if (!Number.isInteger(psm) || psm < 0 || psm > 13) {
      throw new Error('OCR: Ungültiger Tesseract-Seitenmodus.')
    }
    for (const page of checkpoint) {
      if (Number.isSafeInteger(page.pageNumber) && page.pageNumber >= 1 && page.pageNumber <= totalPages &&
        page.metadata.ocr_page_algorithm === OCR_PAGE_ALGORITHM && page.metadata.language === language &&
        page.metadata.render_dpi === OCR_PAGE_RENDER_DPI && page.metadata.psm === psm) {
        pages.set(page.pageNumber, page)
      }
    }
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      signal?.throwIfAborted()
      if (pages.has(pageNumber)) continue
      const prefix = join(tempDir, `page-${pageNumber}`)
      const render = await commandRunner('pdftoppm', [
        '-r', String(OCR_PAGE_RENDER_DPI), '-png', '-singlefile',
        '-f', String(pageNumber), '-l', String(pageNumber), inputPath, prefix,
      ])
      if (!render.ok) {
        errors.push(`OCR: Seite ${pageNumber} konnte nicht gerendert werden. ${render.errorMessage ?? ''}`)
        break
      }
      if (render.stderr.trim()) warnings.push(sanitizeDiagnostic(render.stderr))
      let page: OcrPage
      try {
        page = await readTesseractPage(`${prefix}.png`, { pageNumber, language, psm }, commandRunner)
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
        break
      } finally {
        await rm(`${prefix}.png`, { force: true })
      }
      signal?.throwIfAborted()
      pages.set(pageNumber, page)
      // Persist each page through the existing caller's lease/consent-fenced canonical writer.
      // A failed write aborts here; no later pages run without a durable checkpoint.
      await onProgress?.(result())
    }
    return result()
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function readPdfPageCount(
  inputPath: string,
  commandRunner: ExtractionCommandRunner
): Promise<{ pageCount: number | null; warnings: string[]; errors: string[] }> {
  const result = await commandRunner('pdfinfo', [inputPath], {
    timeoutMs: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  })

  if (!result.ok) {
    return {
      pageCount: null,
      warnings: [],
      errors: [result.errorMessage || 'pdfinfo failed'],
    }
  }

  const match = result.stdout.match(/^Pages:\s+(\d+)/im)
  const pageCount = match ? Number(match[1]) : null
  return {
    pageCount: Number.isFinite(pageCount) ? pageCount : null,
    warnings: result.stderr.trim() ? [sanitizeDiagnostic(result.stderr)] : [],
    errors: [],
  }
}

function buildExtractionResult(input: {
  source: AssetTextSource
  rawText: string
  pageCount: number | null
  confidence: number | null
  warnings: string[]
  errors: string[]
  metadata: Record<string, any>
  segments?: AssetTextExtractionSegment[]
  statusOverride?: AssetTextExtractionAttemptStatus
  maxNormalizedChars?: number
}): AssetTextExtractionResult {
  const rawText = input.rawText
  const completeNormalizedText = normalizeExtractedText(rawText, Infinity)
  const normalizedText = completeNormalizedText.slice(0, input.maxNormalizedChars ?? MAX_EXTRACTED_TEXT_CHARS)
  const omittedChars = completeNormalizedText.length - normalizedText.length
  const qualityState =
    input.statusOverride === 'completed_empty'
      ? 'completed_empty'
      : classifyQualityState(input.source, normalizedText.length)
  const status: AssetTextExtractionAttemptStatus =
    input.statusOverride ?? (qualityState === 'completed_empty' ? 'completed_empty' : 'completed')
  const warnings = [...input.warnings]
  if (omittedChars > 0) {
    warnings.push(`Normalized search text truncated: included ${normalizedText.length} of ${completeNormalizedText.length} UTF-16 code units (${omittedChars} omitted). Full extracted text retained (${rawText.length} UTF-16 code units); read document_text_read with the same asset/version and follow next_cursor until has_more=false, or workspace_read DOCUMENT detail with page next.`)
  }

  if (qualityState === 'completed_empty' && !warnings.includes('extraction_completed_empty')) {
    warnings.push('extraction_completed_empty')
  }
  if (qualityState === 'weak' && !warnings.includes('extraction_text_weak')) {
    warnings.push('extraction_text_weak')
  }

  return {
    text: rawText,
    normalizedText,
    source: input.source,
    status,
    qualityState,
    charCount: rawText.length,
    normalizedCharCount: normalizedText.length,
    pageCount: input.pageCount,
    confidence: normalizedText ? input.confidence : null,
    warnings,
    errors: input.errors,
    segments: input.segments,
    metadata: {
      ...input.metadata,
      input_char_count: input.rawText.length,
      output_truncated: omittedChars > 0,
      output_truncation_scope: 'normalized_search_text',
      normalized_input_char_count: completeNormalizedText.length,
      normalized_output_char_count: normalizedText.length,
      normalized_omitted_char_count: omittedChars,
      warnings: [...new Set([...(Array.isArray(input.metadata.warnings) ? input.metadata.warnings : []), ...warnings])],
      coverage_status: input.metadata.coverage_status ?? coverageForQualityState(qualityState),
    },
  }
}

function buildFailedExtractionResult(input: {
  source: AssetTextSource
  pageCount: number | null
  warnings: string[]
  errors: string[]
  metadata: Record<string, any>
}): AssetTextExtractionResult {
  return {
    text: '',
    normalizedText: '',
    source: input.source,
    status: 'failed',
    qualityState: 'failed',
    charCount: 0,
    normalizedCharCount: 0,
    pageCount: input.pageCount,
    confidence: null,
    warnings: input.warnings,
    errors: input.errors,
    metadata: {
      ...input.metadata,
      coverage_status: input.metadata.coverage_status ?? 'failed',
    },
  }
}

export function classifyQualityState(
  source: AssetTextSource,
  normalizedCharCount: number
): AssetTextExtractionQualityState {
  if (normalizedCharCount <= 0) return 'completed_empty'
  const threshold = source === 'ocr' ? OCR_WEAK_CHAR_THRESHOLD : PDF_NATIVE_WEAK_CHAR_THRESHOLD
  return normalizedCharCount < threshold ? 'weak' : 'usable'
}

function qualityRank(qualityState: AssetTextExtractionQualityState): number {
  switch (qualityState) {
    case 'usable':
      return 3
    case 'weak':
      return 2
    case 'completed_empty':
      return 1
    default:
      return 0
  }
}

function coverageForQualityState(
  qualityState: AssetTextExtractionQualityState
): 'complete_for_request' | 'partial' | 'failed' | 'not_started' {
  if (qualityState === 'usable' || qualityState === 'completed_empty') return 'complete_for_request'
  if (qualityState === 'weak') return 'partial'
  if (qualityState === 'skipped') return 'not_started'
  return 'failed'
}

function normalizeMime(value: string | null | undefined): string {
  return String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase()
}

function fileExtension(filename: string | null | undefined): string {
  const normalized = String(filename || '')
    .trim()
    .toLowerCase()
  const index = normalized.lastIndexOf('.')
  return index >= 0 ? normalized.slice(index + 1) : ''
}

function resolveMimeFormat(mime: string): {
  format: SupportedAssetTextFormat | null
  generic: boolean
  recognized: boolean
  unsafe: boolean
} {
  if (
    ['text/javascript', 'application/javascript', 'text/x-shellscript', 'text/x-python'].includes(
      mime
    )
  ) {
    return { format: null, generic: false, recognized: true, unsafe: true }
  }
  const imageFormats: Record<string, 'jpeg' | 'png' | 'heic' | 'webp'> = {
    'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp',
    'image/heic': 'heic', 'image/heif': 'heic',
  }
  const imageFormat = imageFormats[mime]
  if (imageFormat) return { format: imageFormat, generic: false, recognized: true, unsafe: false }
  if (mime === 'application/pdf')
    return { format: 'pdf', generic: false, recognized: true, unsafe: false }
  const presentationMime: Readonly<Record<string, NativePresentationOfficeFormat>> = {
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.slideshow': 'ppsx',
    'application/vnd.openxmlformats-officedocument.presentationml.template': 'potx',
  }
  const presentation = Object.hasOwn(presentationMime, mime) ? presentationMime[mime] : undefined
  if (presentation) return { format: presentation, generic: false, recognized: true, unsafe: false }
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return { format: 'docx', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    return { format: 'xlsx', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return { format: 'html', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'text/markdown' || mime === 'text/x-markdown') {
    return { format: 'markdown', generic: false, recognized: true, unsafe: false }
  }
  if (['application/jsonl', 'application/x-ndjson', 'application/ndjson'].includes(mime)) {
    return { format: 'jsonl', generic: false, recognized: true, unsafe: false }
  }
  if (['application/json', 'application/ld+json', 'text/json'].includes(mime)) {
    return { format: 'json', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'text/csv' || mime === 'application/csv') {
    return { format: 'csv', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'text/tab-separated-values') {
    return { format: 'tsv', generic: false, recognized: true, unsafe: false }
  }
  if (['application/xml', 'text/xml'].includes(mime)) {
    return { format: 'xml', generic: false, recognized: true, unsafe: false }
  }
  if (['application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml'].includes(mime)) {
    return { format: 'yaml', generic: false, recognized: true, unsafe: false }
  }
  if (['application/rtf', 'text/rtf'].includes(mime)) {
    return { format: 'rtf', generic: false, recognized: true, unsafe: false }
  }
  if (mime === 'message/rfc822')
    return { format: 'eml', generic: false, recognized: true, unsafe: false }
  if (mime === 'text/calendar')
    return { format: 'ics', generic: false, recognized: true, unsafe: false }
  if (mime === 'text/plain') return { format: null, generic: true, recognized: true, unsafe: false }
  if (mime.startsWith('text/'))
    return { format: 'txt', generic: true, recognized: true, unsafe: false }
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    return { format: null, generic: true, recognized: true, unsafe: false }
  }
  if (
    /^(image|audio|video)\//.test(mime) ||
    mime === 'application/msword' ||
    mime.includes('spreadsheet') ||
    mime.includes('presentation')
  ) {
    return { format: null, generic: false, recognized: true, unsafe: false }
  }
  return { format: null, generic: true, recognized: false, unsafe: false }
}

function resolveExtensionFormat(extension: string): SupportedAssetTextFormat | null {
  if (['jpg', 'jpeg'].includes(extension)) return 'jpeg'
  if (extension === 'png') return 'png'
  if (['heic', 'heif'].includes(extension)) return 'heic'
  if (extension === 'webp') return 'webp'
  if (extension === 'pdf') return 'pdf'
  if (['ppt', 'pptx', 'pps', 'ppsx', 'potx'].includes(extension)) return extension as NativePresentationOfficeFormat
  if (extension === 'docx') return 'docx'
  if (extension === 'xlsx') return 'xlsx'
  if (['html', 'htm'].includes(extension)) return 'html'
  if (['md', 'markdown'].includes(extension)) return 'markdown'
  if (['jsonl', 'ndjson'].includes(extension)) return 'jsonl'
  if (extension === 'json') return 'json'
  if (extension === 'csv') return 'csv'
  if (extension === 'tsv') return 'tsv'
  if (extension === 'xml') return 'xml'
  if (['yaml', 'yml'].includes(extension)) return 'yaml'
  if (extension === 'rtf') return 'rtf'
  if (extension === 'log') return 'log'
  if (extension === 'eml') return 'eml'
  if (extension === 'ics') return 'ics'
  if (['txt', 'text'].includes(extension)) return 'txt'
  return null
}

function sourceForFormat(format: SupportedAssetTextFormat): AssetTextSource {
  if (isDocumentImageFormat(format)) return 'ocr'
  if (format === 'pdf' || isPresentationFormat(format)) return 'pdf_native'
  if (format === 'docx') return 'docx'
  if (format === 'xlsx') return 'xlsx'
  if (format === 'markdown') return 'md'
  if (format === 'html') return 'html'
  return 'txt'
}

function extractRtfPlainText(value: string): string {
  return value
    .replace(/\\u(-?\d+)\??/g, (_match, rawCode: string) => {
      const numeric = Number(rawCode)
      const codePoint = numeric < 0 ? numeric + 65_536 : numeric
      return Number.isFinite(codePoint) ? String.fromCharCode(codePoint) : ''
    })
    .replace(/\\'[0-9a-fA-F]{2}/g, (match) =>
      String.fromCharCode(Number.parseInt(match.slice(2), 16))
    )
    .replace(/\\(?:par|line)\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\\\/g, '\\')
    .trim()
}

export function isSafeTextFormat(
  format: SupportedAssetTextFormat
): format is Exclude<SupportedAssetTextFormat, 'pdf' | 'docx' | 'xlsx' | 'jpeg' | 'png' | 'heic' | 'webp'> {
  return format !== 'pdf' && format !== 'docx' && format !== 'xlsx' && !isDocumentImageFormat(format)
}

/** UTF-8 for every text format; CSV, TSV and TXT may also be UTF-16 or Windows-1252. */
function decodeText(
  bytes: Buffer,
  format: SupportedAssetTextFormat
):
  | { ok: true; text: string; encoding: string }
  | { ok: false; failureCode: 'INVALID_UTF8' | 'BINARY_CONTENT'; message: string } {
  let text: string
  let encoding = 'utf-8'
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    const other = format === 'csv' || format === 'tsv' || format === 'txt' ? decodeNonUtf8(bytes) : null
    if (!other) {
      return {
        ok: false,
        failureCode: 'INVALID_UTF8',
        message: 'Text extraction rejected content that is not valid UTF-8.',
      }
    }
    ;({ text, encoding } = other)
  }

  text = text.replace(/^\uFEFF/, '')
  let suspiciousControls = 0
  for (const character of text) {
    const code = character.charCodeAt(0)
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31)) {
      suspiciousControls += 1
    }
  }
  const allowedControls = Math.max(1, Math.floor(text.length * 0.005))
  if (suspiciousControls > allowedControls) {
    return {
      ok: false,
      failureCode: 'BINARY_CONTENT',
      message: 'Text extraction rejected content with a binary control-character profile.',
    }
  }

  return { ok: true, text, encoding }
}

function validateStructuredText(
  format: Exclude<SupportedAssetTextFormat, 'pdf' | 'docx' | 'xlsx'>,
  text: string
): string | null {
  try {
    if (format === 'json') {
      JSON.parse(text)
    } else if (format === 'jsonl') {
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
      for (const line of lines) JSON.parse(line)
    } else if (format === 'yaml') {
      const document = parseYamlDocument(text, { prettyErrors: false })
      if (document.errors.length > 0) return `Malformed YAML: ${document.errors[0].message}`
    }
  } catch (error) {
    return `Malformed ${format.toUpperCase()}: ${error instanceof Error ? error.message : String(error)}`
  }
  return null
}

function segmentPdfText(text: string): AssetTextExtractionSegment[] {
  if (!text) return []
  const segments: AssetTextExtractionSegment[] = []
  let charStart = 0
  let pageNumber = 1
  while (charStart < text.length) {
    const separatorIndex = text.indexOf('\f', charStart)
    const charEnd = separatorIndex >= 0 ? separatorIndex + 1 : text.length
    segments.push({
      kind: 'document_page_text',
      text: text.slice(charStart, charEnd),
      charStart,
      charEnd,
      pageNumber,
    })
    charStart = charEnd
    pageNumber += 1
  }
  return segments
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function normalizeTesseractLanguages(languages: unknown): string {
  const input = Array.isArray(languages) ? languages : ['de', 'en']
  const normalized = input
    .map((language) => String(language || '').toLowerCase())
    .map((language) => {
      if (language === 'de' || language === 'ger' || language === 'deu') return 'deu'
      if (language === 'en' || language === 'eng') return 'eng'
      return language.replace(/[^a-z_]/g, '')
    })
    .filter(Boolean)

  return Array.from(new Set(normalized)).join('+') || 'deu+eng'
}

function sanitizeDiagnostic(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 2_000)
}
