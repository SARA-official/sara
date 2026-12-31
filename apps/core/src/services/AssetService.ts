import { providerBudgetSourceFields, providerBudgetSourceFromJob, withProviderBudgetSource } from '../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { resolveEmailAttachmentIdentity } from './EmailAttachmentIdentityService'
import { isEmailIndexAttachmentReleased } from './email-index/EmailIndexAttachmentRelease'
import { documentImageReader } from './document-ocr/imagePageRead'
import { OCR_PAGE_ALGORITHM, type OcrPage } from './document-ocr/tesseract'
import 'isomorphic-fetch'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto'
import { Transform, type Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { ResponseType } from '@microsoft/microsoft-graph-client'
import { simpleParser } from 'mailparser'
import { createProtectedMicrosoftMailClient } from './MicrosoftEmailService'
import { google } from 'googleapis'
import { Kysely, sql, type RawBuilder, type Transaction } from 'kysely'
import sharp from 'sharp'
import { openTemplatePackage } from '../artifacts/templates/templateZip'
import {
  AssetAuditAction,
  AssetAuditLogTable,
  AssetProcessingJobStatus,
  AssetProcessingJobType,
  AssetTextSource,
  AssetStatus,
  AssetVersionStatus,
  Database,
  getDatabase,
} from '../config/database'
import { withIdleDatabaseConnectionsReleased } from '../config/database-connection-scope'
import * as assetRepository from '../db/repositories/asset'
import { env } from '../config/env'
import { isAfterBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { ConflictError, ValidationError, OperationError } from '../utils/errors'
import { DEMO_ASSET_PROCESSING_TENANT_ID } from '../config/env-loader'
import { getSupabaseServiceClient } from '../lib/auth'
import {
  INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA,
  INTERNAL_TOOL_BROKER_RESULT_KIND,
  TOOL_BROKER_RESULT_ORPHAN_GRACE_MS,
  TOOL_BROKER_RESULT_RETENTION_POLICY,
  internalToolBrokerResultExclusionPredicate,
} from '../toolbroker/ToolBrokerPersistenceBudget'
import { artifactRenderBackingExclusionPredicate } from '../artifacts/assetBackingScope'
import { extractArtifactSourceText } from '../artifacts/artifactSourceText'
import type { ArtifactType } from '../artifacts/types'
import { getPublicAppUrl } from '../utils/publicUrls'
import { integrationAccountService, IntegrationAccountRecord } from './IntegrationAccountService'
import { ChatUploadService } from './ChatUploadService'
import { chatThreadReadableBy } from './ProactivePrivacy'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { getRunTestProvenance } from './logging/AuditLogService'
import { imapMailboxService } from './ImapMailboxService'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { ensurePreparedRetrievalArrival } from './prepared-work/PreparedRetrievalPipelineService'
import { isAudioUploadMime } from '@sara/contracts'
import { recoverStaleAssetTextExtractionJobs } from './AssetTextBackfillService'
import { ASSET_TEXT_FAILURE_CLASS, type AssetTextFailureCode } from './assetTextFailure'
import {
  fileReadRequested, MAIL_NOT_ADMITTED, readMailFileAllowsModel, waitingMailFileStillBlocked,
} from './prepared-work/MailFileModelAdmission'
import {
  audioPresentationSettingsService,
  audioUploadLimitMessage,
} from './AudioPresentationSettingsService'
import {
  AssetTextExtractionResult,
  type AssetTextExtractionInput,
  MAX_DOCUMENT_EXTRACTION_INPUT_BYTES,
  ASSET_TEXT_SEGMENT_ALGORITHM_VERSION,
  buildOverlappingAssetTextSegments,
  buildAssetTextExtractionJobRequests,
  buildSkippedTextExtractionResult,
  CanonicalAssetTextSnapshot,
  extractTextFromBytes,
  isSafeTextFormat,
  normalizeExtractedText,
  classifyQualityState,
  resolveAssetTextExtractionSupport,
  resolveMailImageModelCutoff,
  shouldPromoteTextAttempt,
  shouldRunOcrForCurrentText,
} from './assetTextExtraction'
import { chatUploadFirst } from './assetReadingPriority'
import { readingOfSameContent } from './sameContentReading'
import { UNREADABLE, unreadableReason } from './unreadableFile'
import { nonUtf8CheckFor, uploadedTextMime } from './uploadedTextMime'
import {
  PREPARED_ASSET_ALGORITHM_VERSIONS,
  PREPARED_ASSET_CONFIG_VERSIONS,
  PREPARED_ASSET_READINESS_CONTRACT_VERSION,
  PreparedAssetReadinessService,
  requirementForAssetJobType,
  shouldEnqueuePreparedAssetWork,
} from './prepared-work/PreparedAssetReadinessService'
import { PreparedWorkLedgerService } from './prepared-work/PreparedWorkLedgerService'
import { cancelWorkCaptureAssetJobs } from './prepared-work/WorkCaptureJobCancellation'
import { mailboxReadAccountPredicate, mailboxReadSourcePredicate } from './MailboxReadAccess'
import { emailMessageCorrespondencePredicate } from './MailIdentityService'
import {
  mailAttachmentAssetAccessPredicate,
  mailAttachmentAssetFlag,
  mailAttachmentAssetGrantRequiredFlag,
  PRIVATE_MAIL_ATTACHMENT_VISIBILITY,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from './prepared-metadata/PreparedObjectReadService'
import {
  DEFAULT_UPLOAD_RESOURCE_QUOTAS,
  TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX,
  UploadResourceLifecycleService,
} from './UploadResourceLifecycleService'

// This chooses the parser from bytes; extractors still validate the complete source.
// The optional MIME hint refines only verified UTF-8 text, never a binary signature.
export async function detectAssetContentMime(
  source: Uint8Array,
  mimeHint?: string | null,
  filename?: string | null
): Promise<string | null> {
  const detected = await detectAssetContentPrefix(source, mimeHint, true)
  const check = nonUtf8CheckFor(mimeHint, filename)
  check?.update(Buffer.from(source.buffer, source.byteOffset, source.byteLength))
  return uploadedTextMime(detected, check?.finish(), mimeHint)
}

// A sampled prefix never proves complete UTF-8, an archive directory or an image parse.
async function detectAssetContentPrefix(
  source: Uint8Array,
  mimeHint: string | null | undefined,
  complete: boolean
): Promise<string | null> {
  const bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
  const starts = (signature: number[]) =>
    bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value)
  const peOffset = bytes.length >= 64 && starts([0x4d, 0x5a]) ? bytes.readUInt32LE(0x3c) : -1
  const portableExecutable = peOffset >= 64 && peOffset + 4 <= bytes.length && bytes.readUInt32LE(peOffset) === 0x00004550
  if (portableExecutable || starts([0x7f, 0x45, 0x4c, 0x46])) {
    throw new OperationError(
      'Executable file content is blocked.',
      'UPLOAD_FINALIZE_CONTENT_TYPE_BLOCKED',
      400
    )
  }
  if (bytes.subarray(0, 1024).indexOf(Buffer.from('%PDF-', 'ascii')) >= 0) return 'application/pdf'
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  const header = bytes.subarray(0, 12).toString('ascii')
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif'
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp'
  const tiff = starts([0x49, 0x49, 0x2a, 0]) || starts([0x4d, 0x4d, 0, 0x2a]) ||
    starts([0x49, 0x49, 0x2b, 0]) || starts([0x4d, 0x4d, 0, 0x2b])
  const ftypEnd = bytes.length >= 12 && header.slice(4, 8) === 'ftyp'
    ? Math.min(bytes.readUInt32BE(0), bytes.length) : 0
  let avif = false
  for (let offset = 8; offset + 4 <= ftypEnd; offset += 4) {
    if (offset !== 12 && ['avif', 'avis'].includes(bytes.subarray(offset, offset + 4).toString('ascii'))) avif = true
  }
  let markupOffset = starts([0xef, 0xbb, 0xbf]) ? 3 : 0
  while ([9, 10, 13, 32].includes(bytes[markupOffset])) markupOffset++
  const svg = !tiff && !avif && bytes[markupOffset] === 0x3c && /^[\s\uFEFF]*(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/i.test(bytes.toString('utf8'))
  if (tiff || avif || svg) {
    const candidateMime = svg ? 'image/svg+xml' : tiff ? 'image/tiff' : 'image/avif'
    // Keep the existing SVG refusal before Sharp, and preserve the same downstream skip.
    if (!complete) return candidateMime
    if (svg && hasUnsafeSvgReferences(bytes)) return candidateMime
    // The thumbnail producer never parses larger images. Signature classification preserves
    // their original format without widening its existing processing allowance.
    if (bytes.length > THUMBNAIL_MAX_INPUT_BYTES) return candidateMime
    const image = sharp(bytes, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS })
    if (svg) image.timeout({ seconds: 10 })
    const metadata = await image.metadata().catch(() => null)
    if (svg && metadata?.format === 'svg') return candidateMime
    if (tiff && metadata?.format === 'tiff') return candidateMime
    if (avif && metadata?.format === 'heif' && metadata.compression === 'av1') return candidateMime
    return null
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WAVE') return 'audio/wav'
  if (header.startsWith('FORM') && ['AIFF', 'AIFC'].includes(header.slice(8, 12))) return 'audio/aiff'
  if (header.startsWith('fLaC')) return 'audio/flac'
  if (header.startsWith('OggS') && bytes.length >= 28) {
    const packetOffset = 27 + bytes[26]
    const packet = bytes.subarray(packetOffset, packetOffset + 8).toString('latin1')
    if (packet.startsWith('OpusHead') || packet.startsWith('\x01vorbis') || packet.startsWith('\x7fFLAC')) return 'audio/ogg'
    if (packet.startsWith('\x80theora')) return 'video/ogg'
    return null
  }
  if (starts([0x1a, 0x45, 0xdf, 0xa3])) {
    let webm = false
    let valid = true
    let completeTracks = false
    const trackTypes = new Set<number>()
    const inspectElements = (start: number, end: number, parent = 0) => {
      for (let offset = start; offset < end;) {
        let idBytes = 1
        while (idBytes <= 4 && !(bytes[offset] & (0x80 >> (idBytes - 1)))) idBytes++
        if (idBytes > 4 || offset + idBytes >= end) { valid = false; return }
        let id = 0
        for (let index = 0; index < idBytes; index++) id = id * 256 + bytes[offset + index]
        const sizeOffset = offset + idBytes
        let sizeBytes = 1
        while (sizeBytes <= 8 && !(bytes[sizeOffset] & (0x80 >> (sizeBytes - 1)))) sizeBytes++
        if (sizeBytes > 8 || sizeOffset + sizeBytes > end) { valid = false; return }
        let length = BigInt(bytes[sizeOffset] & ((0x80 >> (sizeBytes - 1)) - 1))
        for (let index = 1; index < sizeBytes; index++) length = length * 256n + BigInt(bytes[sizeOffset + index])
        const content = sizeOffset + sizeBytes
        const unknownLength = length === (1n << BigInt(7 * sizeBytes)) - 1n
        const truncated = !unknownLength && length > BigInt(end - content)
        if (truncated && complete) { valid = false; return }
        if (truncated && ![0x18538067, 0x1654ae6b, 0xae].includes(id)) return
        const next = unknownLength || truncated ? end : content + Number(length)
        if (id === 0x1654ae6b && !truncated && !unknownLength) completeTracks = true
        if (id === 0x4282 && parent === 0x1a45dfa3) webm = bytes.subarray(content, next).toString('ascii') === 'webm'
        else if (id === 0x83 && parent === 0xae && next === content + 1) trackTypes.add(bytes[content])
        else if ((parent === 0 && [0x1a45dfa3, 0x18538067].includes(id)) ||
                 (parent === 0x18538067 && id === 0x1654ae6b) ||
                 (parent === 0x1654ae6b && id === 0xae)) inspectElements(content, next, id)
        offset = next
      }
    }
    inspectElements(0, bytes.length)
    if (!valid || !webm) return null
    if (trackTypes.has(1)) return 'video/webm'
    if (trackTypes.has(2) && (complete || completeTracks)) return 'audio/webm'
    return null
  }
  const adtsHeaderBytes = bytes[1] & 1 ? 7 : 9
  const adtsFrameBytes = ((bytes[3] & 3) << 11) | (bytes[4] << 3) | (bytes[5] >> 5)
  if (bytes.length >= adtsHeaderBytes && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0 &&
      ((bytes[2] >> 2) & 15) < 13 && adtsFrameBytes >= adtsHeaderBytes && adtsFrameBytes <= bytes.length) {
    return 'audio/aac'
  }
  const mpegAudioFrame = bytes.length >= 4 && bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0 && ((bytes[1] >> 3) & 3) !== 1 &&
    ((bytes[1] >> 1) & 3) !== 0 && (bytes[2] >> 4) !== 15 &&
    ((bytes[2] >> 2) & 3) !== 3
  if (header.startsWith('ID3') || mpegAudioFrame) {
    return 'audio/mpeg'
  }
  if (bytes.length >= 12 && header.slice(4, 8) === 'ftyp') {
    // ISO BMFF brands describe a container, not its tracks. An MP4 video must not
    // acquire the audio upload allowance merely because its major brand is "isom".
    const handlers = new Set<string>()
    let completeMoov = false
    const inspectAtoms = (start: number, end: number, containers: string[]) => {
      for (let offset = start; offset + 8 <= end;) {
        let length = bytes.readUInt32BE(offset)
        const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii')
        let headerBytes = 8
        if (length === 1) {
          if (offset + 16 > end) return
          const extended = bytes.readBigUInt64BE(offset + 8)
          if (extended > BigInt(Number.MAX_SAFE_INTEGER)) return
          length = Number(extended)
          headerBytes = 16
        } else if (length === 0) length = end - offset
        if (length < headerBytes || (complete && offset + length > end)) return
        if (kind === 'moov' && offset + length <= end) completeMoov = true
        const atomEnd = Math.min(offset + length, end)
        const content = offset + headerBytes
        if (kind === 'hdlr' && containers.length === 0 && content + 12 <= atomEnd) {
          handlers.add(bytes.subarray(content + 8, content + 12).toString('ascii'))
        } else if (kind === containers[0]) {
          inspectAtoms(content, atomEnd, containers.slice(1))
        }
        offset += length
      }
    }
    inspectAtoms(0, bytes.length, ['moov', 'trak', 'mdia'])
    if (handlers.has('vide')) return 'video/mp4'
    if (handlers.has('soun') && (complete || completeMoov)) return 'audio/mp4'
    return null
  }
  if (starts([0x50, 0x4b, 0x03, 0x04]) || starts([0x50, 0x4b, 0x05, 0x06])) {
    // Read the complete ZIP directory with the existing dependency. Member order is arbitrary:
    // a large first entry must not hide a supported document behind a sniffing prefix.
    if (!complete) return 'application/zip'
    const archive = await openTemplatePackage(bytes).catch(() => null)
    if (archive) {
      const names = Object.keys(archive.files)
      if (names.some((name) => name.startsWith('word/'))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      if (names.some((name) => name.startsWith('xl/'))) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      if (names.some((name) => name.startsWith('ppt/'))) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    }
    return 'application/zip'
  }
  if (!complete) return null
  if (bytes.length === 0 || bytes.some((value) => value < 0x20 && ![9, 10, 12, 13].includes(value))) return null
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const hintedMime = normalizeMime(mimeHint || '')
    return hintedMime.startsWith('text/') ? hintedMime : 'text/plain'
  } catch {
    return null
  }
}

// Only a complete, single-disk central directory inside the retained tail earns Office MIME.
function officeMimeFromZipTail(tail: Buffer, tailStart: number, totalSize: number): string {
  const generic = 'application/zip'
  for (let end = tail.length - 22; end >= 0; end--) {
    if (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) continue
    const count = tail.readUInt16LE(end + 10)
    const directorySize = tail.readUInt32LE(end + 12)
    const directoryStart = tail.readUInt32LE(end + 16)
    if (tail.readUInt16LE(end + 4) !== 0 || tail.readUInt16LE(end + 6) !== 0 ||
        tail.readUInt16LE(end + 8) !== count || count === 0xffff ||
        directorySize === 0xffffffff || directoryStart === 0xffffffff ||
        directoryStart < tailStart || directoryStart + directorySize !== tailStart + end ||
        tailStart + tail.length !== totalSize) return generic
    let offset = directoryStart - tailStart
    const names: string[] = []
    for (let entry = 0; entry < count; entry++) {
      if (offset + 46 > end || tail.readUInt32LE(offset) !== 0x02014b50) return generic
      const nameLength = tail.readUInt16LE(offset + 28)
      const next = offset + 46 + nameLength + tail.readUInt16LE(offset + 30) + tail.readUInt16LE(offset + 32)
      if (next > end || tail.readUInt16LE(offset + 34) !== 0) return generic
      names.push(tail.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'))
      offset = next
    }
    if (offset !== end) return generic
    if (names.some((name) => name.startsWith('word/'))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    if (names.some((name) => name.startsWith('xl/'))) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    if (names.some((name) => name.startsWith('ppt/'))) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    return generic
  }
  return generic
}

const ASSET_BUCKET = 'assets'
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024
const RESUMABLE_THRESHOLD_BYTES = 6 * 1024 * 1024
const DEFAULT_SIGNED_URL_TTL_SECONDS = 5 * 60
const MAX_LIST_IMAGE_BYTES = 256 * 1024
const THUMBNAIL_MAX_INPUT_BYTES = 20 * 1024 * 1024
const THUMBNAIL_MAX_INPUT_PIXELS = 40_000_000
const MODEL_IMAGE_MAX_INPUT_BYTES = THUMBNAIL_MAX_INPUT_BYTES
const MODEL_IMAGE_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MODEL_IMAGE_MAX_EDGE = 2048
const THUMBNAIL_MAX_OUTPUT_BYTES = 256 * 1024
const THUMBNAIL_EDGE = 256
const THUMBNAIL_VARIANT = 'thumb_256'
/** Not a stored derivative: made from the original on each read, so every image has one at once. */
const PREVIEW_VARIANT = 'preview'
/** 400 CSS px (the largest single picture in a chat) on a 3x phone, with a little to spare. */
const PREVIEW_EDGE = 1280
const THUMBNAIL_MODE = 'sharp_webp_resize'
const THUMBNAIL_BACKFILL_SOURCE = 'thumbnail_backfill'
const THUMBNAIL_FORMAT_REFRESH = 1
const THUMBNAIL_REFRESH_MIMES = ['image/svg+xml', 'image/gif', 'image/avif', 'image/tiff']
const THUMBNAIL_FORMAT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/gif': 'gif',
  'image/avif': 'heif',
  'image/tiff': 'tiff',
}
const THUMBNAIL_STORAGE_ERROR_MAX_BYTES = 4 * 1024
const ASSET_JOB_CANCELLED_BY_USER = 'ASSET_JOB_CANCELLED_BY_USER'

type ModelImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

const MODEL_IMAGE_MIME_BY_FORMAT: Record<string, ModelImageMime> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const SAFE_IMAGE_READ_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'AggregateError',
])

function safeImageReadFailureClass(error: unknown): string {
  if (!error || typeof error !== 'object') return 'unknown'
  const candidate = error as { code?: unknown; name?: unknown }
  if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
    return candidate.code
  }
  return typeof candidate.name === 'string' && SAFE_IMAGE_READ_ERROR_NAMES.has(candidate.name)
    ? candidate.name
    : 'unknown'
}

function hasPotentialModelImageMime(mimeHint?: string | null): boolean {
  const mime = normalizeMime(mimeHint || '')
  return (
    mime === 'application/octet-stream' ||
    Object.values(MODEL_IMAGE_MIME_BY_FORMAT).includes(mime as ModelImageMime)
  )
}

interface ModelImageInfo {
  mime: ModelImageMime
  width: number
  height: number
  hasAlpha: boolean
}

async function inspectModelImage(
  bytes: Buffer,
  mimeHint?: string | null
): Promise<ModelImageInfo | null> {
  if (bytes.byteLength <= 0 || bytes.byteLength > MODEL_IMAGE_MAX_INPUT_BYTES) return null
  const hintedMime = normalizeMime(mimeHint || '')
  const hintedIsGeneric = hintedMime === 'application/octet-stream'
  if (
    !hintedIsGeneric &&
    !Object.values(MODEL_IMAGE_MIME_BY_FORMAT).includes(hintedMime as ModelImageMime)
  ) {
    return null
  }

  try {
    const metadata = await sharp(bytes, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS }).metadata()
    const actualMime = metadata.format ? MODEL_IMAGE_MIME_BY_FORMAT[metadata.format] : null
    if (
      !actualMime ||
      (!hintedIsGeneric && hintedMime !== actualMime) ||
      !metadata.width ||
      !metadata.height ||
      metadata.width * metadata.height > THUMBNAIL_MAX_INPUT_PIXELS ||
      (metadata.pages || 1) > 1
    ) {
      return null
    }
    return {
      mime: actualMime,
      width: metadata.width,
      height: metadata.height,
      hasAlpha: metadata.hasAlpha === true,
    }
  } catch {
    return null
  }
}

async function prepareModelImageView(
  bytes: Buffer,
  source: ModelImageInfo
): Promise<{
  bytes: Buffer
  mime: ModelImageMime
  imageTransform?: {
    source: { width: number; height: number; bytes: number }
    sent: { width: number; height: number; bytes: number }
    format: 'image/webp'
  }
} | null> {
  if (
    bytes.byteLength <= MODEL_IMAGE_MAX_OUTPUT_BYTES &&
    Math.max(source.width, source.height) <= MODEL_IMAGE_MAX_EDGE
  ) {
    return { bytes, mime: source.mime }
  }

  for (const quality of [85, 75, 65]) {
    const output = await sharp(bytes, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS })
      .timeout({ seconds: 10 })
      .rotate()
      .resize(MODEL_IMAGE_MAX_EDGE, MODEL_IMAGE_MAX_EDGE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality, alphaQuality: 100 })
      .toBuffer({ resolveWithObject: true })

    if (
      output.info.format !== 'webp' ||
      !output.info.width ||
      output.info.width > MODEL_IMAGE_MAX_EDGE ||
      !output.info.height ||
      output.info.height > MODEL_IMAGE_MAX_EDGE ||
      output.data.byteLength <= 0 ||
      output.data.byteLength > MODEL_IMAGE_MAX_OUTPUT_BYTES ||
      (source.hasAlpha && output.info.channels !== 4)
    ) {
      continue
    }

    return {
      bytes: output.data,
      mime: 'image/webp',
      imageTransform: {
        source: { width: source.width, height: source.height, bytes: bytes.byteLength },
        sent: {
          width: output.info.width,
          height: output.info.height,
          bytes: output.data.byteLength,
        },
        format: 'image/webp',
      },
    }
  }

  return null
}

/**
 * A picture for the screen, made from the original the reader may already read. Null means the original
 * itself is the preview: it is small, animated, an SVG, or sharp cannot read it.
 */
async function makeImagePreview(bytes: Buffer, mimeHint?: string | null): Promise<Buffer | null> {
  const mime = normalizeMime(mimeHint || '')
  const format = THUMBNAIL_FORMAT_BY_MIME[mime]
  if (!format || format === 'svg' || bytes.byteLength > THUMBNAIL_MAX_INPUT_BYTES) return null
  // Most browsers cannot show a TIFF, so its original is never the preview.
  const showable = format !== 'tiff'
  try {
    const image = sharp(bytes, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS })
    const metadata = await image.metadata()
    if (metadata.format !== format || !metadata.width || !metadata.height || (metadata.pages || 1) > 1) {
      return null
    }
    if (
      showable &&
      bytes.byteLength <= THUMBNAIL_MAX_OUTPUT_BYTES &&
      Math.max(metadata.width, metadata.height) <= PREVIEW_EDGE
    ) {
      return null
    }
    const preview = await image
      .timeout({ seconds: 10 })
      .rotate()
      .resize(PREVIEW_EDGE, PREVIEW_EDGE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer()
    return showable && preview.byteLength >= bytes.byteLength ? null : preview
  } catch {
    return null
  }
}

export interface PersistInternalToolBrokerResultInput {
  tenantId: string
  principal: InternalToolBrokerResultPrincipal
  brokerRunId: string
  bytes: Buffer
  sha256: string
  expiresAt: Date
  retentionPolicy: typeof TOOL_BROKER_RESULT_RETENTION_POLICY
}

export type InternalToolBrokerResultPrincipal =
  | { kind: 'user'; userId: string }
  | { kind: 'run'; brokerRunId: string }

export interface PersistedInternalToolBrokerResult {
  assetId: string
  assetVersionId: string
  sha256: string
  sizeBytes: number
  expiresAt: Date
  retentionPolicy: typeof TOOL_BROKER_RESULT_RETENTION_POLICY
}

export interface ReadInternalToolBrokerResultInput {
  tenantId: string
  assetVersionId: string
  expectedPrincipal: InternalToolBrokerResultPrincipal
  expectedBrokerRunId?: string
  expectedSha256?: string
  now?: Date
}

function resolveInternalToolBrokerResultPrincipal(input: {
  tenantId: string
  brokerRunId: string
  ownerId: string
  metadata: Record<string, unknown>
}): InternalToolBrokerResultPrincipal | null {
  // Backings created before explicit principal metadata were necessarily user-owned: headless
  // backing was rejected at the run boundary. Preserve their cleanup accounting without ever
  // treating a marker-less row as a run principal.
  if (
    input.metadata.principal_kind === undefined &&
    input.metadata.principal_tenant_id === undefined &&
    input.metadata.principal_user_id === undefined &&
    input.metadata.principal_run_id === undefined
  ) {
    return { kind: 'user', userId: input.ownerId }
  }
  if (input.metadata.principal_tenant_id !== input.tenantId) return null
  if (input.metadata.principal_kind === 'run') {
    const runId = input.metadata.principal_run_id
    return typeof runId === 'string' && runId === input.brokerRunId && runId === input.ownerId
      ? { kind: 'run', brokerRunId: runId }
      : null
  }
  if (input.metadata.principal_kind === 'user') {
    const userId = input.metadata.principal_user_id
    return typeof userId === 'string' && userId === input.ownerId ? { kind: 'user', userId } : null
  }
  return null
}

function internalToolBrokerResultPrincipalMatches(
  actual: InternalToolBrokerResultPrincipal | null,
  expected: InternalToolBrokerResultPrincipal
): boolean {
  if (!actual || actual.kind !== expected.kind) return false
  return actual.kind === 'user'
    ? actual.userId === (expected as { kind: 'user'; userId: string }).userId
    : actual.brokerRunId === (expected as { kind: 'run'; brokerRunId: string }).brokerRunId
}

export interface InternalToolBrokerResultRead {
  bytes: Buffer
  sha256: string
  expiresAt: Date
}

export interface InternalToolBrokerCleanupResult {
  inspected: number
  removed: number
  failed: number
}

export interface InternalToolBrokerCleanupBatch {
  tenantId: string
  candidateCount: number
}

type InternalToolBrokerUploadLifecycle = Pick<
  UploadResourceLifecycleService,
  'reserve' | 'bindPending' | 'settle' | 'release' | 'finalizeExclusiveInternalReclaimInTransaction'
>

function internalToolBrokerResultCleanupEligibility(input: {
  now: Date
  orphanCutoff: Date
  referenced: RawBuilder<boolean>
}): RawBuilder<boolean> {
  return sql<boolean>`(
    (
      av.metadata ->> 'late_storage_cleanup_pending' = 'true'
      AND (
        av.metadata ->> 'late_storage_cleanup_after' IS NULL
        OR length(av.metadata ->> 'late_storage_cleanup_after') <> 24
        OR av.metadata ->> 'late_storage_cleanup_after' <= ${input.now.toISOString()}
      )
    )
    OR (
      av.metadata ->> 'late_storage_cleanup_pending' IS DISTINCT FROM 'true'
      AND (
        av.metadata ->> 'expires_at' IS NULL
        OR length(av.metadata ->> 'expires_at') <> 24
        OR av.metadata ->> 'expires_at' <= ${input.now.toISOString()}
        OR (av.created_at <= ${input.orphanCutoff} AND NOT (${input.referenced}))
      )
    )
  )`
}

/**
 * An asset a user-facing route cannot name: it does not exist in the tenant, it is deleted, or it
 * was ingested from a mail attachment in another member's mailbox. The three are one error
 * on purpose, so a colleague's attachment answers exactly like an id that does not exist.
 */
export class AssetNotFoundError extends Error {
  readonly statusCode = 404
  readonly code = 'NOT_FOUND'

  constructor(message = 'Asset not found') {
    super(message)
    this.name = 'AssetNotFoundError'
  }
}

export class AssetFileNotReadyError extends Error {
  readonly statusCode = 409
  readonly code = 'ASSET_FILE_NOT_READY'

  constructor() {
    super('Asset file is not ready')
    this.name = 'AssetFileNotReadyError'
  }
}

/**
 * The acting user's mailbox scope for a user-facing asset read or mutation. With it, an
 * asset ingested from an email attachment resolves only when its parent email is in that user's
 * own active mailboxes (`mailAttachmentAssetAccessPredicate`). Chat files follow their conversations.
 * Other assets keep tenant scope. Internal pipelines and service-role ingest routes stay tenant-wide.
 */
export interface AssetMailboxScope {
  mailbox_access?: PreparedObjectMailboxAccess
}

/**
 * Separates the `is_mail_attachment` flag a scoped lookup selected from the asset row, so the row a
 * route returns is unchanged, and turns it into the private-mail visibility marker. The scoped
 * lookup already permits only the mailbox owner or an explicit reader; internal authority is removed.
 */
function splitMailAttachmentFlag<
  Row extends { is_mail_attachment?: boolean | null; mailbox_read_grant_required?: boolean | null },
>(
  scopedRow: Row
): {
  row: Omit<Row, 'is_mail_attachment' | 'mailbox_read_grant_required'>
  visibility: { visibility?: typeof PRIVATE_MAIL_ATTACHMENT_VISIBILITY }
} {
  const {
    is_mail_attachment: isMailAttachment,
    mailbox_read_grant_required: _grantRequired,
    ...row
  } = scopedRow
  return {
    row,
    visibility: isMailAttachment === true ? { visibility: PRIVATE_MAIL_ATTACHMENT_VISIBILITY } : {},
  }
}

function normalizeMime(value: string): string {
  return value.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream'
}

function hasUnsafeSvgReferences(source: Buffer): boolean {
  const svg = source.toString('utf8')
  if (
    svg.includes('\0') ||
    /<!\s*(?:DOCTYPE|ENTITY)\b|@import\b|<\s*(?:script|foreignObject|xi:include)\b|\bxml:base\s*=/i.test(
      svg
    )
  ) {
    return true
  }
  const isExternal = (value: string) => !/^(?:#|data:)/i.test(value.trim())
  for (const match of svg.matchAll(/\b(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gi)) {
    if (isExternal(match[2] ?? '')) return true
  }
  for (const match of svg.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    if (isExternal(match[1] ?? match[2] ?? match[3] ?? '')) return true
  }
  return false
}

class AssetPreparationBlockedError extends Error {
  constructor(
    readonly code: 'NO_AI_USAGE' | 'SOURCE_DELETED' | 'PREPARED_WORK_CANCELLED' | typeof MAIL_NOT_ADMITTED,
    message: string
  ) {
    super(message)
    this.name = 'AssetPreparationBlockedError'
  }
}

class AssetJobCancelledError extends Error {
  constructor() {
    super('Asset processing job was cancelled by its owner.')
    this.name = 'AssetJobCancelledError'
  }
}

function hasOwnerCancellationCode(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    (value as { code?: unknown }).code === ASSET_JOB_CANCELLED_BY_USER
  )
}

// Internal execution context only; never populated from a job payload or an error's prose.
type AssetTextFailureContext = {
  stage: 'source_lookup' | 'storage_download' | 'extract' | 'persist' | 'finalize'
  code?: unknown
}

function assetTextFailureCause(
  jobType: 'text_extract' | 'ocr',
  error: unknown,
  context?: AssetTextFailureContext
) {
  const candidate = context?.code ??
    (error && typeof error === 'object' && 'code' in error ? error.code : undefined)
  const code = typeof candidate === 'string' && Object.hasOwn(ASSET_TEXT_FAILURE_CLASS, candidate)
    ? candidate as AssetTextFailureCode : null
  return {
    stage: context?.stage ?? jobType,
    code: code ?? 'UNKNOWN',
    class: code ? ASSET_TEXT_FAILURE_CLASS[code] : 'unknown',
  }
}

class NonRetryableAssetIngestError extends Error {
  constructor(
    readonly code:
      | 'MICROSOFT_ATTACHMENT_CONTENT_MISSING'
      | 'MICROSOFT_ATTACHMENT_CONTENT_INVALID'
      | 'MICROSOFT_ATTACHMENT_TOO_LARGE'
      | 'MICROSOFT_ATTACHMENT_UNSUPPORTED_TYPE'
      | 'MICROSOFT_ATTACHMENT_RAW_UNAVAILABLE'
      | 'EMAIL_INDEX_RELEASE_REVOKED',
    message: string
  ) {
    super(message)
    this.name = 'NonRetryableAssetIngestError'
  }
}

type ThumbnailProcessingErrorCode =
  | 'THUMBNAIL_SOURCE_NOT_FOUND'
  | 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED'
  | 'THUMBNAIL_SOURCE_READ_FAILED'
  | 'THUMBNAIL_UPLOAD_FAILED'
  | 'THUMBNAIL_PROCESSING_FAILED'

class ThumbnailProcessingError extends Error {
  constructor(
    readonly code: ThumbnailProcessingErrorCode,
    readonly failureClass: 'source_missing' | 'storage' | 'unexpected',
    readonly retryable: boolean,
    readonly httpStatus: number | null = null,
    readonly storageStatus: number | null = null
  ) {
    super(code)
    this.name = 'ThumbnailProcessingError'
  }
}

function thumbnailHttpStatus(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const status = Number(value)
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
}

export async function thumbnailStorageError(
  error: any,
  operation: 'download' | 'upload'
): Promise<ThumbnailProcessingError> {
  const response = error?.originalError
  const httpStatus = thumbnailHttpStatus(error?.status) ?? thumbnailHttpStatus(response?.status)
  let storageStatus = thumbnailHttpStatus(error?.statusCode)
  let storageLabel: string | null = null

  // Storage JS download returns an unparsed Response for errors. Inspect a bounded clone only;
  // the raw body can contain object paths or provider text and must not be persisted.
  if (response && typeof response.clone === 'function' && !response.bodyUsed) {
    try {
      const reader = response.clone().body?.getReader()
      if (reader) {
        const chunks: Buffer[] = []
        let size = 0
        let truncated = false
        try {
          while (true) {
            const next = await reader.read()
            if (next.done) break
            if (next.value.byteLength > THUMBNAIL_STORAGE_ERROR_MAX_BYTES - size) {
              truncated = true
              break
            }
            chunks.push(Buffer.from(next.value))
            size += next.value.byteLength
          }
        } finally {
          void reader.cancel().catch(() => undefined)
        }
        if (!truncated) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (body && typeof body === 'object' && !Array.isArray(body)) {
            storageStatus = thumbnailHttpStatus(body.statusCode) ?? storageStatus
            storageLabel = typeof body.error === 'string' ? body.error : null
          }
        }
      }
    } catch {
      // An unparseable/oversized error remains a retryable storage failure.
    }
  }

  if (
    operation === 'download' &&
    (httpStatus === null || httpStatus === 400 || httpStatus === 404) &&
    storageStatus === 404 &&
    storageLabel === 'not_found'
  ) {
    return new ThumbnailProcessingError(
      'THUMBNAIL_SOURCE_NOT_FOUND',
      'source_missing',
      false,
      httpStatus,
      storageStatus
    )
  }
  return new ThumbnailProcessingError(
    operation === 'download' ? 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED' : 'THUMBNAIL_UPLOAD_FAILED',
    'storage',
    true,
    httpStatus,
    storageStatus
  )
}

const MIME_DENYLIST = new Set([
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-executable',
  'application/x-elf',
  'application/x-mach-binary',
  'application/x-sh',
  'application/x-shellscript',
  'text/x-shellscript',
  'application/x-bat',
  'text/x-python',
  'application/javascript',
  'text/javascript',
  'application/x-httpd-php',
  'application/x-php',
])

const EXTENSION_DENYLIST = new Set([
  'exe',
  'dll',
  'bat',
  'cmd',
  'com',
  'msi',
  'scr',
  'ps1',
  'sh',
  'bash',
  'zsh',
  'php',
  'js',
  'jar',
])

function getAssetDownloadTokenSecret(): string {
  const secret = env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!secret || secret.length < 32) {
    throw new Error('Download token signing secret is not configured')
  }
  return secret
}

function signAssetDownloadPayload(payload: AssetDownloadTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', getAssetDownloadTokenSecret())
    .update(body)
    .digest('base64url')
  return `${body}.${signature}`
}

function signedAssetFileUrl(payload: AssetDownloadTokenPayload): string {
  const token = signAssetDownloadPayload(payload)
  return `${getPublicAppUrl()}/api/assets/${encodeURIComponent(payload.asset_id)}/file?token=${encodeURIComponent(token)}`
}

function verifyAssetDownloadToken(token: string): AssetDownloadTokenPayload {
  const [body, signature] = token.split('.')
  if (!body || !signature) {
    throw new Error('Invalid download token')
  }

  const expected = createHmac('sha256', getAssetDownloadTokenSecret()).update(body).digest()
  const actual = Buffer.from(signature, 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('Invalid download token')
  }

  let payload: AssetDownloadTokenPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw new Error('Invalid download token')
  }

  if (!payload.asset_id || !payload.asset_version_id || !payload.tenant_id || !payload.filename) {
    throw new Error('Invalid download token')
  }
  if (
    payload.variant !== undefined &&
    payload.variant !== THUMBNAIL_VARIANT &&
    payload.variant !== PREVIEW_VARIANT
  ) {
    throw new Error('Invalid download token')
  }
  if (payload.variant === THUMBNAIL_VARIANT && !payload.derivative_id) {
    throw new Error('Invalid download token')
  }
  if (!Number.isFinite(payload.exp) || payload.exp < Math.floor(Date.now() / 1000)) {
    throw new Error('Expired download token')
  }

  if (
    payload.mailbox_read_grant_required !== undefined &&
    (payload.mailbox_read_grant_required !== true ||
      typeof payload.user_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.user_id))
  ) {
    throw new Error('Invalid download token')
  }

  return payload
}

type ActorType = 'user' | 'system'

export interface EntityLinkInput {
  entity_type: string
  entity_id: string
}

export interface AssetSourceInput {
  source_provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
  source_account_id?: string | null
  source_object_id: string
  source_parent_type?: string | null
  source_parent_id?: string | null
}

export interface GeneratedAssetLookupResult {
  asset_id: string
  asset_version_id: string
  version_number: number
  storage_path: string
  version_status: AssetVersionStatus
}

interface AssetDownloadTokenPayload {
  user_id?: string
  mailbox_read_grant_required?: true

  tenant_id: string
  asset_id: string
  asset_version_id: string
  version_number: number
  filename: string
  variant?: typeof THUMBNAIL_VARIANT | typeof PREVIEW_VARIANT
  derivative_id?: string
  exp: number
}

/** Only grant-dependent tokens bind new authority; ordinary and owner payloads stay unchanged. */
function mailboxReadGrantTokenAuthority(
  row: { mailbox_read_grant_required?: boolean | null },
  access: PreparedObjectMailboxAccess | undefined
):
  | Pick<AssetDownloadTokenPayload, 'user_id' | 'mailbox_read_grant_required'>
  | Record<string, never> {
  if (row.mailbox_read_grant_required !== true) return {}
  const actor = access?.mailboxOwnerUserId
  if (!actor || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actor)) {
    throw new AssetNotFoundError()
  }
  return { user_id: actor, mailbox_read_grant_required: true }
}

function isReadyThumbnailDerivative(
  row:
    | {
        variant: string
        status: string
        mime: string | null
        width: number | null
        height: number | null
        size_bytes: number | null
        metadata: any
      }
    | null
    | undefined
): boolean {
  const size = Number(row?.size_bytes)
  return Boolean(
    row?.variant === THUMBNAIL_VARIANT &&
    row.status === 'ready' &&
    row.mime === 'image/webp' &&
    row.metadata?.mode === THUMBNAIL_MODE &&
    Number.isSafeInteger(row.width) &&
    Number.isSafeInteger(row.height) &&
    row.width! > 0 &&
    row.height! > 0 &&
    row.width! <= THUMBNAIL_EDGE &&
    row.height! <= THUMBNAIL_EDGE &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    size <= THUMBNAIL_MAX_OUTPUT_BYTES
  )
}

function isThumbnailBackfillJob(row: {
  job_type?: AssetProcessingJobType
  payload?: any
}): boolean {
  return row.job_type === 'image_transform' && row.payload?.source === THUMBNAIL_BACKFILL_SOURCE
}

export interface InitUploadInput {
  work_capture_slot_id?: string
  capture_duration_seconds?: number
  work_capture_id?: string

  tenant_id: string
  owner_id: string
  filename: string
  mime: string
  size: number
  title?: string
  description?: string
  entity_links?: EntityLinkInput[]
  read_only?: boolean
  no_ai_usage?: boolean
}

export interface InitUploadResult {
  /** Internal receipt: the route releases only the superseded quota attempt, never its bytes. */
  superseded_asset_version_id?: string
  already_uploaded?: boolean
  reused_upload?: boolean

  asset_id: string
  asset_version_id: string
  version_number: number
  bucket: string
  storage_path: string
  signed_upload_url: string
  signed_upload_token?: string
  max_size_bytes: number
  resumable_recommended: boolean
}

export interface FinalizeUploadInput extends AssetMailboxScope {
  tenant_id: string
  actor_id: string
  asset_id: string
  asset_version_id: string
  actual_size: number
  checksum?: string
  detected_mime?: string
  authoritative_storage?: ObservedStorageObject
}

export interface InitIngestInput {
  tenant_id: string
  owner_id: string
  filename: string
  mime: string
  size?: number | null
  title?: string
  description?: string
  entity_links?: EntityLinkInput[]
  source?: AssetSourceInput
}

export interface CreateGeneratedAssetInput {
  tenant_id: string
  owner_id: string
  actor_id?: string | null
  actor_type?: ActorType
  filename: string
  mime: string
  bytes: Buffer
  title?: string
  description?: string | null
  read_only?: boolean
  no_ai_usage?: boolean
  entity_links?: EntityLinkInput[]
  source?: AssetSourceInput
  audit_source: string
  /**
   * A file derived from a Work capture recording: the asset joins that capture (so it is private
   * to the capture's owner everywhere) without a media slot, linked to the recording. The
   * database guard decides whether that is allowed (migration V20261009100200).
   */
  work_capture_derived?: { capture_id: string; from_asset_id: string; key: string }
  /** The recording this file is derived from: it hangs on the same mails from its first moment. */
  mail_links_of?: string
}
export interface CreateGeneratedAssetResult {
  asset_id: string
  asset_version_id: string
  version_number: number
  filename: string
  checksum: string
  size_bytes: number
  dedup_reused: boolean
}

const ARTIFACT_RENDER_OUTPUT_AUDIT_SOURCE = 'artifact_render_worker'

/** Files derived from a recording (transcript, pieces): source key prefix, audit source, folders. */
export const AUDIO_DERIVED_SOURCE_PREFIX = 'audio_transcript'
const AUDIO_DERIVED_AUDIT_SOURCE = 'audio_transcription_derived'
export const AUDIO_TRANSCRIPT_ROOT_FOLDER = 'Audio-Transkripte'
/**
 * The pieces folder of ONE recording. Two recordings with the same name must not share a folder,
 * so the name ends with the first eight characters of the recording's asset id.
 */
export function audioSegmentFolderName(recordingName: string, audioAssetId: string): string {
  return `${recordingName.trim() || 'Aufnahme'} – Abschnitte (${audioAssetId.replace(/-/g, '').slice(0, 8)})`
}
/**
 * Folders are visible to the whole workspace (`asset_folders` has no capture privacy; only the
 * placement of a file in a folder is private). The pieces of a Work capture recording therefore
 * do not get a folder named after the recording — its name, its creator and its creation time
 * would tell every member that a private recording exists. They share this one neutral folder;
 * each member sees only their own files in it.
 */
export const AUDIO_CAPTURE_SEGMENT_FOLDER = 'Eingangskorb – Abschnitte'
/** Where a capture-derived file keeps its key (`asset_versions.metadata`). */
const AUDIO_CAPTURE_DERIVED_KEY_FIELD = 'audio_derived_key'
/** Several recordings share the capture pieces folder: the piece names carry the recording. */
function captureSegmentFilename(filename: string, audioAssetId: string): string {
  return `${audioAssetId.replace(/-/g, '').slice(0, 8)}_${filename}`
}

export type CreateGeneratedArtifactOutputInput = Omit<CreateGeneratedAssetInput, 'audit_source'>

export interface CreateStreamedAssetInput extends Omit<CreateGeneratedAssetInput, 'bytes'>, AssetMailboxScope {
  stream: Readable
  max_bytes: number
  declared_size?: number | null
}

export interface ObservedStorageObject {
  size_bytes: number
  checksum_sha256: string
  mime: string
  etag: string | null
}

export class StreamedAssetLimitError extends Error {
  readonly code = 'UPLOAD_STREAM_LIMIT_EXCEEDED'

  constructor(readonly limitBytes: number) {
    super(`Upload stream exceeded the ${limitBytes} byte limit.`)
    this.name = 'StreamedAssetLimitError'
  }
}

export class PersistedVersionReadLimitError extends Error {
  constructor() {
    super('The stored file exceeds the byte limit.')
  }
}

// This bounds synchronous routing only; larger files keep the complete durable extraction path.
const INLINE_SAFE_TEXT_UPLOAD_MAX_BYTES = 64 * 1024

export function createBoundedUploadStream(maxBytes: number, captureMaxBytes = 0): {
  stream: Transform
  observation: () => { size_bytes: number; checksum_sha256: string }
  takeCapturedBytes: () => Buffer | null
  discardCapturedBytes: () => void
} {
  const checksum = createHash('sha256')
  let observedBytes = 0
  let captured: Buffer[] | null = captureMaxBytes > 0 ? [] : null
  const stream = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      observedBytes += bytes.byteLength
      if (observedBytes > maxBytes) {
        captured = null
        callback(new StreamedAssetLimitError(maxBytes))
        return
      }
      if (captured) {
        if (observedBytes <= captureMaxBytes) captured.push(Buffer.from(bytes))
        else captured = null // Never extract a retained prefix as though it were the whole file.
      }
      checksum.update(bytes)
      callback(null, bytes)
    },
    destroy(error, callback) {
      if (error) captured = null
      callback(error)
    },
  })
  return {
    stream,
    takeCapturedBytes: () => {
      const bytes = captured ? Buffer.concat(captured, observedBytes) : null
      captured = null
      return bytes
    },
    discardCapturedBytes: () => { captured = null },
    observation: () => ({
      size_bytes: observedBytes,
      checksum_sha256: checksum.copy().digest('hex'),
    }),
  }
}

export interface FinalizeIngestInput {
  tenant_id: string
  asset_id: string
  asset_version_id: string
  actual_size: number
  checksum?: string
  detected_mime?: string
}

export interface ListAssetsInput extends AssetMailboxScope {
  allow_human_attachment_read?: boolean
  work_capture_id?: string

  tenant_id: string
  cursor?: string
  limit?: number
  type?: 'image' | 'document' | 'audio' | 'video' | 'other'
  tag?: string
  folder_id?: string
  entity_type?: string
  entity_id?: string
  uploader?: string
  date_from?: Date
  date_to?: Date
  size_min?: number
  size_max?: number
  search?: string
}

export interface UpdateAssetInput extends AssetMailboxScope {
  tenant_id: string
  actor_id: string
  asset_id: string
  title?: string | null
  description?: string | null
  read_only?: boolean
  no_ai_usage?: boolean
  tags?: string[]
  folder_ids?: string[]
  entity_links?: EntityLinkInput[]
}

export interface DuplicateAssetLookupInput extends AssetMailboxScope {
  tenant_id: string
  actor_id: string
  size_bytes: number
  name: string
  mime?: string | null
  fingerprint?: string | null
  /** A complete-file SHA-256 is directly comparable with asset_versions.checksum. */
  fingerprint_kind?: 'full_sha256' | 'head_tail_sha256_v1'
  /** `server` is reserved for a digest observed from uploaded bytes; pre-upload values are hints. */
  fingerprint_authority?: 'server' | 'candidate'
  exclude_asset_id?: string
}

export interface DuplicateAssetMatch {
  asset_id: string
  name: string
  uploaded_at: string
  mime: string | null
  size_bytes: number
  confidence: 'exact' | 'probable'
}

export interface DuplicateAssetLookupResult {
  status: 'checked' | 'unavailable'
  matches: DuplicateAssetMatch[]
  matches_count: number
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (value: string) => UUID_PATTERN.test(value)

/** Record types a file can be linked to from the DAM and from the record's own page. */
export const LINKABLE_ASSET_ENTITY_TYPES = ['contact', 'company', 'project', 'initiative', 'task'] as const
export type LinkableAssetEntityType = (typeof LINKABLE_ASSET_ENTITY_TYPES)[number]

export interface AssetEntityLinkChangeInput {
  tenant_id: string
  actor_id: string
  asset_id: string
  entity_type: LinkableAssetEntityType
  entity_id: string
  operation: 'link' | 'unlink'
  mailbox_access?: PreparedObjectMailboxAccess
}

export interface AssetHistoryEntry {
  id: string
  action: string
  actor_type: 'user' | 'system'
  actor_id: string | null
  created_at: string
  link: { entity_type: string; entity_id: string; operation: 'link' | 'unlink'; label: string | null } | null
  fields: string[]
}

export interface BoardRecordAssetLinkInput {
  tenant_id: string
  actor_id: string
  board_id?: string
  record_id: string
  asset_id: string
  operation: 'link' | 'unlink'
}

export interface CreateFolderInput {
  tenant_id: string
  actor_id: string
  name: string
  parent_id?: string | null
}

export interface PlaceChatUploadInput {
  tenant_id: string
  actor_id: string
  asset_id: string
  thread_id: string
}

export interface PrepareEmailAttachmentIngestInput {
  /** Server-only S-02 source identity for deferred signal attachment work. */
  index_release_source_hash?: string
  tenant_id: string
  user_id: string
  email_attachment_id: string
  email_message_id: string
  filename: string | null
  mime: string | null
  size_bytes: number | null
  source_provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
  source_account_id: string
  source_object_id: string
  provider_message_id: string
  provider_attachment_id: string
}

interface CursorPayload {
  created_at: string
  id: string
}

interface AttachmentIngestPayload {
  index_release_source_hash?: string
  google_embedded_part_id?: string
  email_attachment_id: string
  source_provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
  source_account_id: string
  provider_message_id: string
  provider_attachment_id: string
}

export type ImageAttachmentMail = {
  email_attachment_id: string | null
  email_message_id: string
  filename: string | null
  sent_at: Date | null
  subject: string | null
}

type ImageAssetVersion = {
  asset_id: string
  asset_status: AssetStatus
  asset_mime: string | null
  original_filename: string
  asset_version_id: string
  asset_version_status: AssetVersionStatus
  version_mime: string | null
  version_filename: string
  version_size_bytes: number | string | null
  is_mail_attachment: boolean
  no_ai_usage?: boolean
}

class ImageAttachmentUnavailableError extends OperationError {
  constructor(readonly reason: 'ATTACHMENT_DELETED_AT_PROVIDER' | 'ATTACHMENT_BYTES_UNAVAILABLE') {
    super('The mail provider did not deliver this image.', 'MAIL_IMAGE_UNAVAILABLE', 502, {
      reason,
    })
  }
}

/** Check the exact parent mail even when an attachment has no DAM asset to scope. */
export function readableImageAttachmentMail(alias: string, access: PreparedObjectMailboxAccess) {
  const owner = access.mailboxOwnerUserId
  if (!owner || !access.hasActiveMailbox) return sql<boolean>`FALSE`
  const tenant = sql.ref(`${alias}.tenant_id`)
  const id = sql.ref(`${alias}.id`)
  return sql<boolean>`(
    ${tenant} = ${access.tenantId}::uuid
    AND ${emailMessageCorrespondencePredicate(alias)}
    AND ${mailboxReadSourcePredicate(
      {
        tenantId: `${alias}.tenant_id`,
        ownerUserId: `${alias}.user_id`,
        sourceAccountId: `${alias}.source_account_id`,
      },
      owner,
      access.allowReadGrants
    )}
    AND NOT EXISTS (
      SELECT 1 FROM public.object_ref AS ref
      WHERE ref.tenant_id = ${tenant} AND ref.object_type = 'email_message' AND ref.object_id = ${id}
        AND ref.privacy_flags ? 'mail_account_archive'
    )
  )`
}

export function imageAttachmentNoAi(mailAlias: string, attachmentId: string | RawBuilder<unknown>) {
  const id = typeof attachmentId === 'string' ? sql.ref(attachmentId) : attachmentId
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.object_ref AS ref
    WHERE ref.tenant_id = ${sql.ref(`${mailAlias}.tenant_id`)} AND ref.no_ai_usage
      AND ((ref.object_type = 'email_message' AND ref.object_id = ${sql.ref(`${mailAlias}.id`)})
        OR (ref.object_type = 'email_attachment' AND ref.object_id = ${id}))
  )`
}

interface AttachmentBytesResult {
  bytes: Buffer
  mime: string | null
  filename: string | null
}

/** A file name as people wrote it: Unicode kept, only path-unsafe characters replaced. */
export function displayFilename(filename: string, fallback: string): string {
  const name = filename
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
  return name.length > 0 ? name : fallback
}

function normalizeFilename(filename: string): string {
  const trimmed = filename.trim()
  const noSlashes = trimmed.replace(/[\\/]+/g, '-')
  const normalized = noSlashes.replace(/\s+/g, ' ')
  const safe = normalized.replace(/[^a-zA-Z0-9._\- ]/g, '_')
  return safe.length > 0 ? safe.slice(0, 180) : `file-${randomUUID().slice(0, 8)}.bin`
}

function extensionOf(filename: string): string | null {
  const idx = filename.lastIndexOf('.')
  if (idx < 0 || idx === filename.length - 1) return null
  return filename.slice(idx + 1).toLowerCase()
}

function titleFromFilename(filename: string): string {
  const idx = filename.lastIndexOf('.')
  if (idx <= 0) return filename
  return filename.slice(0, idx)
}

function toAssetType(mime: string): 'image' | 'document' | 'audio' | 'video' | 'other' {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'

  if (
    mime === 'application/pdf' ||
    mime.includes('officedocument') ||
    mime.includes('msword') ||
    mime.includes('spreadsheet') ||
    mime.includes('presentation') ||
    mime.startsWith('text/')
  ) {
    return 'document'
  }

  return 'other'
}

function decodeCursor(cursor: string): CursorPayload {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf-8')
    const parsed = JSON.parse(json) as CursorPayload
    if (!parsed.created_at || !parsed.id) {
      throw new Error('Invalid cursor payload')
    }
    return parsed
  } catch {
    throw new Error('Invalid cursor')
  }
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url')
}

function decodeBase64Url(base64Url: string): Buffer {
  const normalized = base64Url.replace(/-/g, '+').replace(/_/g, '/')
  const pad = normalized.length % 4
  const padded = pad ? normalized + '='.repeat(4 - pad) : normalized
  return Buffer.from(padded, 'base64')
}

/** Version states whose bytes are fully stored (see `readPersistedVersion`). */
const PERSISTED_VERSION_READABLE_STATUSES: readonly AssetVersionStatus[] = ['ready', 'processing']

/** Metadata of a transcript row without the per-model variants, which carry transcript text. */
function withoutTranscriptVariants<T>(metadata: T): T {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata
  if (!('variants' in (metadata as Record<string, unknown>))) return metadata
  const rest = { ...(metadata as Record<string, unknown>) }
  delete rest.variants
  return rest as T
}

/**
 * Whether text derived from a Work capture's recording may leave the service: the owner's
 * processing consent stands and AI use is not switched off. The single transcript reader applies
 * the same two conditions; the variants must never be readable where that text is not.
 */
function captureDerivedTextReadable(asset: {
  processing_authorized_at?: unknown
  no_ai_usage?: unknown
  owner_id?: unknown
}): boolean {
  // A recording is private to the person who made it; nobody else is handed its transcripts.
  const reader = getDatabaseTenantContext()?.userId
  return (
    Boolean(asset.processing_authorized_at) &&
    asset.no_ai_usage !== true &&
    Boolean(reader) &&
    asset.owner_id === reader
  )
}

function gateTranscriptVariants<T extends { variants: unknown[] }>(
  transcript: T | null,
  asset: { processing_authorized_at?: unknown; no_ai_usage?: unknown; owner_id?: unknown }
): T | null {
  if (!transcript || captureDerivedTextReadable(asset)) return transcript
  return { ...transcript, variants: [] }
}

export interface ReadAssetNowForChatInput {
  tenantId: string; userId: string; assetId: string; assetVersionId: string; signal: AbortSignal
}
export interface ChatAssetReading {
  assetId: string; assetVersionId: string
  text: import('kysely').Selectable<Database['asset_text']>
  segments: Array<import('kysely').Selectable<Database['asset_text_segment']>>
}
export class ChatAssetReadingError extends Error {
  constructor(public readonly code: 'IN_PROGRESS' | 'ABORTED' | 'CANCELLED' | 'FAILED' | 'UNSUPPORTED' | 'ACCESS_DENIED', message: string) {
    super(message)
    this.name = 'ChatAssetReadingError'
  }
}

export class AssetService {
  private bucketEnsured = false

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly internalUploadLifecycle: InternalToolBrokerUploadLifecycle = new UploadResourceLifecycleService(
      db as Kysely<any>
    )
  ) {}

  /**
   * User-facing Board detail uses the same mailbox ownership scope as the ordinary Asset routes.
   * Keep it here so CoreEngine writes and route reads cannot drift in how email attachments are
   * scoped; model-facing reads continue to use the default active-only policy.
   */
  async mailboxAccessForUser(
    tenantId: string,
    userId: unknown
  ): Promise<PreparedObjectMailboxAccess> {
    return resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
      tenantId,
      userId,
      humanAssetRead: true,
    })
  }

  /** Add or remove one Asset link on a custom Board record after its Board read gate passed. */
  async setBoardRecordAssetLink(input: BoardRecordAssetLinkInput): Promise<{
    asset_id: string
    record_id: string
    operation: 'link' | 'unlink'
    changed: boolean
  }> {
    const access = await this.mailboxAccessForUser(input.tenant_id, input.actor_id)
    return this.db.transaction().execute(async (trx) => {
      const writableRecord = await trx
        .selectFrom('custom_entity_record as record')
        .innerJoin(
          'entity_type_definition as entity_type',
          'entity_type.id',
          'record.entity_type_id'
        )
        .select('record.id')
        .where('record.id', '=', input.record_id)
        .where('record.tenant_id', '=', input.tenant_id)
        .where('record.archived_at', 'is', null)
        .where('entity_type.tenant_id', '=', input.tenant_id)
        .where('entity_type.entity_kind', '=', 'custom')
        .where('entity_type.backing_type', '=', 'generic_record')
        .where('entity_type.status', '=', 'active')
        .where('entity_type.archived_at', 'is', null)
        .forShare()
        .executeTakeFirst()
      if (!writableRecord) throw new AssetNotFoundError()

      const writableAsset = await this.writableAssetId(input.tenant_id, input.asset_id, access, trx)
        .$if(input.operation === 'link', (qb) => qb.where('writable.work_capture_id', 'is', null))
        .forShare()
        .executeTakeFirst()
      if (!writableAsset) throw new AssetNotFoundError()

      let changed = false
      if (input.operation === 'link') {
        changed = await this.addEntityLink(
          writableAsset.id,
          {
            entity_type: 'custom_entity_record',
            entity_id: input.record_id,
          },
          trx
        )
      } else {
        const result = await trx
          .deleteFrom('asset_entity_links')
          .where('asset_id', '=', writableAsset.id)
          .where('entity_type', '=', 'custom_entity_record')
          .where('entity_id', '=', input.record_id)
          .executeTakeFirst()
        changed = Number(result.numDeletedRows ?? 0) > 0
      }

      if (changed) {
        await this.insertAuditLog(
          {
            tenant_id: input.tenant_id,
            asset_id: input.asset_id,
            asset_version_id: null,
            action: 'update',
            actor_id: input.actor_id,
            actor_type: 'user',
            metadata: {
              ...(input.board_id ? { board_id: input.board_id } : {}),
              entity_type: 'custom_entity_record',
              entity_id: input.record_id,
              operation: input.operation,
            },
          },
          trx
        )
      }

      return {
        asset_id: input.asset_id,
        record_id: input.record_id,
        operation: input.operation,
        changed,
      }
    })
  }

  /**
   * Add or remove exactly one link between a file and a contact, company, project, initiative or
   * task. Adding never replaces the other links; each change is written to the file history.
   */
  async setAssetEntityLink(input: AssetEntityLinkChangeInput): Promise<{ changed: boolean }> {
    if (!(LINKABLE_ASSET_ENTITY_TYPES as readonly string[]).includes(input.entity_type)) {
      throw new ValidationError('Unsupported link type')
    }
    const access = input.mailbox_access ?? (await this.mailboxAccessForUser(input.tenant_id, input.actor_id))
    const changed = await this.db.transaction().execute(async (trx) => {
      const writableAsset = await this.writableAssetId(input.tenant_id, input.asset_id, access, trx)
        .$if(input.operation === 'link', (qb) => qb.where('writable.work_capture_id', 'is', null))
        .forShare()
        .executeTakeFirst()
      if (!writableAsset) throw new AssetNotFoundError()

      let changed = false
      if (input.operation === 'link') {
        const labels = await this.entityLinkLabels(
          input.tenant_id,
          [{ entity_type: input.entity_type, entity_id: input.entity_id }],
          trx
        )
        if (!labels.has(`${input.entity_type}:${input.entity_id}`)) throw new AssetNotFoundError()
        changed = await this.addEntityLink(
          writableAsset.id,
          { entity_type: input.entity_type, entity_id: input.entity_id },
          trx
        )
      } else {
        const result = await trx
          .deleteFrom('asset_entity_links')
          .where('asset_id', '=', writableAsset.id)
          .where('entity_type', '=', input.entity_type)
          .where('entity_id', '=', input.entity_id)
          .executeTakeFirst()
        changed = Number(result.numDeletedRows ?? 0) > 0
      }

      if (changed) {
        await this.insertAuditLog(
          {
            tenant_id: input.tenant_id,
            asset_id: input.asset_id,
            asset_version_id: null,
            action: 'update',
            actor_id: input.actor_id,
            actor_type: 'user',
            metadata: {
              entity_type: input.entity_type,
              entity_id: input.entity_id,
              operation: input.operation,
            },
          },
          trx
        )
      }
      return changed
    })
    if (changed) this.queueAssetKnowledgeRefresh(input.tenant_id, input.asset_id, 'asset_link')
    return { changed }
  }

  /**
   * The tenant's stored file bytes as the upload quota counts them, with the quota they are checked
   * against. `null` when the quota aggregate does not answer for this request.
   */
  async getStorageUsage(
    tenantId: string
  ): Promise<{ stored_bytes: number; stored_objects: number; limit_bytes: number } | null> {
    const totals = await sql<{ stored_bytes: string | number; stored_objects: string | number }>`
      SELECT stored_bytes, stored_objects FROM public.sara_upload_quota_totals_v1(${tenantId}::uuid)
    `.execute(this.db)
    const row = totals.rows[0]
    if (!row) return null
    return {
      stored_bytes: Number(row.stored_bytes) || 0,
      stored_objects: Number(row.stored_objects) || 0,
      limit_bytes: DEFAULT_UPLOAD_RESOURCE_QUOTAS.storageLogicalBytes,
    }
  }

  /** The file history (newest first) after the caller passed the file's read gate. */
  async getAssetHistory(
    tenantId: string,
    assetId: string,
    scope: AssetMailboxScope = {},
    limit = 50
  ): Promise<{ items: AssetHistoryEntry[] }> {
    await this.getById(tenantId, assetId, scope)
    const rows = await this.db
      .selectFrom('asset_audit_log')
      .select(['id', 'action', 'actor_type', 'actor_id', 'created_at', 'metadata'])
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', assetId)
      .where('action', '!=', 'view')
      .orderBy('created_at', 'desc')
      .limit(Math.min(Math.max(limit, 1), 200))
      .execute()
    const linkRows = rows.flatMap((row) => {
      const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : null
      return meta && typeof meta.entity_type === 'string' && typeof meta.entity_id === 'string'
        ? [{ entity_type: meta.entity_type as string, entity_id: meta.entity_id as string }]
        : []
    })
    const labels = await this.entityLinkLabels(tenantId, linkRows)
    return {
      items: rows.map((row) => {
        const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
        const isLink =
          typeof meta.entity_type === 'string' &&
          typeof meta.entity_id === 'string' &&
          (meta.operation === 'link' || meta.operation === 'unlink')
        return {
          id: row.id,
          action: row.action,
          actor_type: row.actor_type,
          actor_id: row.actor_id,
          created_at: new Date(row.created_at).toISOString(),
          link: isLink
            ? {
                entity_type: meta.entity_type,
                entity_id: meta.entity_id,
                operation: meta.operation,
                label: labels.get(`${meta.entity_type}:${meta.entity_id}`) ?? null,
              }
            : null,
          fields: Array.isArray(meta.fields) ? meta.fields.filter((f: unknown) => typeof f === 'string') : [],
        }
      }),
    }
  }

  /**
   * Display names of linked contacts, companies, projects, initiatives and tasks in this tenant,
   * keyed `type:id`. A record that does not exist (or was deleted) has no entry.
   */
  private async entityLinkLabels(
    tenantId: string,
    links: Array<{ entity_type: string; entity_id: string }>,
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<Map<string, string>> {
    const ids = (type: string) => [
      ...new Set(links.filter((l) => l.entity_type === type && isUuid(l.entity_id)).map((l) => l.entity_id)),
    ]
    const labels = new Map<string, string>()
    const put = (type: string, id: string, label: string) => labels.set(`${type}:${id}`, label)
    const contactIds = ids('contact')
    const companyIds = ids('company')
    const projectIds = ids('project')
    const initiativeIds = ids('initiative')
    const taskIds = ids('task')
    await Promise.all([
      contactIds.length
        ? executor
            .selectFrom('contact')
            .select(['id', 'first_name', 'last_name', sql<string | null>`contacts->>'email'`.as('email')])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', contactIds)
            .execute()
            .then((rows) =>
              rows.forEach((r) =>
                put('contact', r.id, `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || r.email || '')
              )
            )
        : null,
      companyIds.length
        ? executor
            .selectFrom('company')
            .select(['id', 'name'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', companyIds)
            .where('deleted_at', 'is', null)
            .execute()
            .then((rows) => rows.forEach((r) => put('company', r.id, r.name)))
        : null,
      projectIds.length
        ? executor
            .selectFrom('project')
            .select(['id', 'name'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', projectIds)
            // Schema V1 `project` has no deleted_at (same scope as the record search).
            .execute()
            .then((rows) => rows.forEach((r) => put('project', r.id, r.name)))
        : null,
      // Projects are served by the initiative store (`/api/projects` is a compatibility alias of
      // initiatives), so a project link's id is an initiative id; the legacy table is read too.
      initiativeIds.length || projectIds.length
        ? executor
            .selectFrom('initiative')
            .select(['id', 'name'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', [...new Set([...initiativeIds, ...projectIds])])
            .execute()
            .then((rows) =>
              rows.forEach((r) => {
                if (initiativeIds.includes(r.id)) put('initiative', r.id, r.name)
                if (projectIds.includes(r.id) && !labels.has(`project:${r.id}`)) put('project', r.id, r.name)
              })
            )
        : null,
      taskIds.length
        ? executor
            .selectFrom('task')
            .select(['id', 'title'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', taskIds)
            .where('deleted_at', 'is', null)
            .execute()
            .then((rows) => rows.forEach((r) => put('task', r.id, r.title)))
        : null,
    ])
    return labels
  }

  private queueAssetKnowledgeRefresh(tenantId: string, assetId: string, source: string) {
    void this.db
      .selectFrom('assets')
      .select('work_capture_id')
      .where('id', '=', assetId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
      .then((asset) =>
        asset && !asset.work_capture_id
          ? getKnowledgeJobService().enqueueEntityRefresh({
              tenantId,
              entityType: 'asset',
              entityId: assetId,
              source,
            })
          : undefined
      )
      .catch((error) => {
        console.error('[AssetService] Failed to queue asset knowledge refresh', {
          tenantId,
          assetId,
          source,
          errorClass: safeImageReadFailureClass(error),
        })
      })
  }

  private invalidateAssetKnowledge(tenantId: string, assetId: string) {
    void getKnowledgeJobService()
      .invalidatePrimaryEntity(tenantId, 'asset', assetId)
      .catch((error) => {
        console.error('[AssetService] Failed to invalidate asset knowledge', {
          tenantId,
          assetId,
          error,
        })
      })
  }

  /**
   * Restricts ordinary AssetService REST lookups to user-facing rows, then adds chat and mailbox scope.
   * Artifact and Tool-Broker backing keep their internal read/recovery contracts. Direct model,
   * Prepared and Note SQL readers have separate call sites; this wrapper does not fence those.
   * Human attachment grants are opt-in at REST read entry points only; every mutation keeps the
   * default owner-only capture scope, including writableAssetId's statement-local guard.
   */
  private scopeAssetLookup(
    table: 'assets' | 'a' | 'writable' | 'source' | 'target',
    access: PreparedObjectMailboxAccess | undefined,
    allowHumanAttachmentRead = false
  ) {
    return <QB extends { where(expression: RawBuilder<boolean>): QB }>(qb: QB): QB => {
      const publicOnly = qb.where(
        assetRepository.workspaceAssetVisibility(
          table,
          getDatabaseTenantContext()?.userId ?? null,
          allowHumanAttachmentRead
        )
      )
      return access
        ? publicOnly.where(
            assetRepository.chatFileAccessPredicate(table, access.tenantId, access.mailboxOwnerUserId)
          ).where(
            mailAttachmentAssetAccessPredicate(
              { tenantId: `${table}.tenant_id`, assetId: `${table}.id` },
              access
            )
          )
        : publicOnly
    }
  }

  /**
   * The asset's id while it is still the caller's to change: same tenant, not deleted, and inside
   * the caller's mailbox scope when one is passed. The mutating statements carry it in their own
   * WHERE, so a write cannot land on an asset that became foreign (or was deleted) after the lookup
   * that authorised it; such a write matches no row and the mutation answers not-found.
   */
  private writableAssetId(
    tenantId: string,
    assetId: string,
    access: PreparedObjectMailboxAccess | undefined,
    executor: Kysely<Database> | Transaction<Database> = this.db
  ) {
    return (
      executor
        .selectFrom('assets as writable')
        .select('writable.id')
        .where('writable.id', '=', assetId)
        .where('writable.tenant_id', '=', tenantId)
        .where('writable.deleted_at', 'is', null)
        // A read grant never authorizes this mutation subquery, even if the caller passes read access.
        .$call(
          this.scopeAssetLookup(
            'writable',
            access ? { ...access, allowReadGrants: false } : undefined
          )
        )
    )
  }

  async authorizeWorkCaptureProcessing(input: {
    tenantId: string
    userId: string
    assetId: string
  }) {
    if (
      getDatabaseTenantContext()?.userId !== input.userId ||
      getDatabaseTenantContext()?.tenantId !== input.tenantId
    )
      throw new AssetNotFoundError()
    const asset = await this.db.transaction().execute(async (trx) => {
      const { asset, capture } = await this.lockOwnedCaptureAsset(trx, input)
      if (capture.deleted_at || asset.status === 'uploading' || asset.no_ai_usage)
        throw new ConflictError(
          'Capture processing is unavailable before upload, after trash, or while AI use is restricted'
        )
      if (!asset.processing_authorized_at) {
        await assetRepository.setWorkCaptureProcessingAuthorization(
          trx,
          input.tenantId,
          asset.id,
          new Date()
        )
      }
      return asset
    })
    const version = await this.db
      .selectFrom('asset_versions')
      .selectAll()
      .where('asset_id', '=', asset.id)
      .where('version_number', '=', asset.current_version)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    // Repeated explicit actions reuse canonical job uniqueness/readiness, including recovery after an interrupted enqueue.
    await this.enqueuePostUploadJobs(
      input.tenantId,
      asset.id,
      version.id,
      version.mime,
      version.filename
    )
    if (!asset.processing_authorized_at)
      await this.insertAuditLog({
        tenant_id: input.tenantId,
        asset_id: asset.id,
        asset_version_id: version.id,
        action: 'update',
        actor_id: input.userId,
        actor_type: 'user',
        metadata: { processing_consent: 'owner_explicit' },
      })
    return this.getById(input.tenantId, asset.id)
  }

  private async lockOwnedCaptureAsset(
    trx: Transaction<Database>,
    input: { tenantId: string; userId: string; assetId: string },
    lockAsset = true
  ) {
    const pointer = await trx
      .selectFrom('assets')
      .select('work_capture_id')
      .where('id', '=', input.assetId)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_id', '=', input.userId)
      .where('work_capture_id', 'is not', null)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!pointer?.work_capture_id) throw new AssetNotFoundError()
    // All capture mutation paths take the capture lock before any asset/version lock.
    const capture = await trx
      .selectFrom('work_capture')
      .select(['id', 'deleted_at'])
      .where('id', '=', pointer.work_capture_id)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_user_id', '=', input.userId)
      .forUpdate()
      .executeTakeFirst()
    if (!capture) throw new AssetNotFoundError()
    const asset = await trx
      .selectFrom('assets')
      .selectAll()
      .where('id', '=', input.assetId)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_id', '=', input.userId)
      .where('work_capture_id', '=', capture.id)
      .where('deleted_at', 'is', null)
      .$if(lockAsset, (query) => query.forUpdate())
      .executeTakeFirst()
    if (!asset) throw new AssetNotFoundError()
    return { asset, capture }
  }

  async revokeWorkCaptureProcessing(input: { tenantId: string; userId: string; assetId: string }) {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== input.tenantId || context.userId !== input.userId)
      throw new AssetNotFoundError()
    await this.db.transaction().execute(async (trx) => {
      // Retain the capture lock; cancel source/prepared jobs before taking the asset write lock.
      const { asset } = await this.lockOwnedCaptureAsset(trx, input, false)
      await cancelWorkCaptureAssetJobs(trx, {
        tenantId: input.tenantId,
        assetIds: [asset.id],
        reason: 'consent_withdrawn',
      })
      if (!asset.processing_authorized_at) return
      await assetRepository.setWorkCaptureProcessingAuthorization(trx, input.tenantId, asset.id, null)
      await this.insertAuditLog(
        {
          tenant_id: input.tenantId,
          asset_id: asset.id,
          action: 'update',
          actor_id: input.userId,
          actor_type: 'user',
          metadata: { processing_consent: 'owner_withdrawn' },
        },
        trx
      )
    })
    return this.getById(input.tenantId, input.assetId)
  }

  async persistWorkCaptureAudioTranscript(input: {
    tenantId: string
    userId: string
    assetId: string
    assetVersionId: string
    text: string
    language: string | null
    provider: string
    model: string
    /** The model selected in the settings; differs from `model` when the fallback answered. */
    selectedModel?: string
    fallbackUsed?: boolean
    primaryFailureReason?: string | null
    /** Provider status and its own sanitised words for the selected model's failure. */
    primaryFailureDetail?: string | null
    /** Compare mode: every model's result for this recording, texts included. */
    variants?: Array<Record<string, unknown>>
    requestId: string | null
    startedAt: Date
  }) {
    return this.persistAudioTranscript(input, { requireWorkCapture: true })
  }

  /**
   * Stores the transcript of ANY audio asset of the caller (Work capture, chat upload, task
   * attachment) in `asset_text`. A Work capture keeps its capture lock and its processing
   * authorization check; every other asset is locked on its own row. `partial` is stored as
   * such (`coverage_status = 'partial'`, `output_truncated = true`, the missing time ranges in
   * the metadata), so no reader can take a transcript with gaps for a complete one.
   */
  async persistAudioTranscript(
    input: {
      tenantId: string
      userId: string
      assetId: string
      assetVersionId: string
      text: string
      language: string | null
      provider: string
      model: string
      selectedModel?: string
      fallbackUsed?: boolean
      primaryFailureReason?: string | null
      primaryFailureDetail?: string | null
      variants?: Array<Record<string, unknown>>
      requestId: string | null
      startedAt: Date
      /** Default `complete`. */
      coverage?: 'complete' | 'partial'
      /** Text-free facts about a transcript built from several requests. */
      longAudio?: {
        durationSeconds: number | null
        segments: Array<{
          index: number
          from_seconds: number
          to_seconds: number
          status: 'ok' | 'missing'
        }>
        missingRanges: Array<{ from_seconds: number; to_seconds: number; reason: string }>
      }
    },
    options: { requireWorkCapture?: boolean } = {}
  ) {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== input.tenantId || context.userId !== input.userId)
      throw new AssetNotFoundError()
    const partial = input.coverage === 'partial'
    return this.db.transaction().execute(async (trx) => {
      const pointer = await trx
        .selectFrom('assets')
        .select('work_capture_id')
        .where('id', '=', input.assetId)
        .where('tenant_id', '=', input.tenantId)
        .where('owner_id', '=', input.userId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!pointer) throw new AssetNotFoundError()
      const isWorkCapture =
        pointer.work_capture_id !== null && pointer.work_capture_id !== undefined
      if (options.requireWorkCapture && !isWorkCapture) throw new AssetNotFoundError()
      if (isWorkCapture) {
        const locked = await this.lockOwnedCaptureAsset(trx, input)
        if (locked.capture.deleted_at) throw new AssetNotFoundError()
      }
      const asset = await trx
        .selectFrom('assets as a')
        .innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
        .select([
          'a.work_capture_id',
          'a.processing_authorized_at',
          'a.no_ai_usage',
          'v.mime',
          'v.status',
        ])
        .where('a.id', '=', input.assetId)
        .where('a.tenant_id', '=', input.tenantId)
        .where('a.owner_id', '=', input.userId)
        .where('a.work_capture_id', isWorkCapture ? 'is not' : 'is', null)
        .where('a.deleted_at', 'is', null)
        .where('v.id', '=', input.assetVersionId)
        .whereRef('v.version_number', '=', 'a.current_version')
        .where('v.deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!asset) throw new AssetNotFoundError()
      if (
        (isWorkCapture && !asset.processing_authorized_at) ||
        asset.no_ai_usage ||
        asset.status === 'uploading' ||
        !['audio/', 'video/'].some((prefix) => normalizeMime(asset.mime).startsWith(prefix))
      ) {
        throw new ConflictError(
          'Private audio transcription is not authorized or its source is not ready'
        )
      }
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-text-write:${input.assetVersionId}`}, 0))`.execute(
        trx
      )
      const normalized = normalizeExtractedText(input.text)
      const result: AssetTextExtractionResult = {
        text: input.text,
        normalizedText: normalized,
        source: 'unknown',
        status: input.text.length ? 'completed' : 'completed_empty',
        qualityState: input.text.length ? 'usable' : 'completed_empty',
        charCount: input.text.length,
        normalizedCharCount: normalized.length,
        pageCount: null,
        confidence: null,
        warnings: [],
        errors: [],
        metadata: {
          provenance: 'voice_input.transcription',
          provider: input.provider,
          model: input.model,
          model_used: input.model,
          selected_model: input.selectedModel ?? input.model,
          fallback_used: input.fallbackUsed === true,
          primary_failure_reason: input.primaryFailureReason ?? null,
          primary_failure_detail: input.primaryFailureDetail ?? null,
          language: input.language,
          request_id: input.requestId,
          asset_version_id: input.assetVersionId,
          input_char_count: input.text.length,
          coverage_status: partial ? 'partial' : 'complete_for_request',
          output_truncated: partial,
          ...(input.longAudio
            ? {
                transcript_kind: 'long_audio',
                duration_seconds: input.longAudio.durationSeconds,
                segment_count: input.longAudio.segments.length,
                segments: input.longAudio.segments,
                missing_ranges: input.longAudio.missingRanges,
              }
            : {}),
        },
      }
      await this.recordTextExtractionAttempt(
        {
          tenant_id: input.tenantId,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          asset_processing_job_id: null,
          result,
          started_at: input.startedAt,
          finished_at: new Date(),
        },
        trx
      )
      // The per-model variants carry transcript TEXT. They are stored only next to the transcript
      // itself (asset_text, read under the same consent gate as its text) and never in the
      // extraction attempt above, whose metadata is read by pipelines that expect no content.
      await this.promoteAssetText(
        input.assetVersionId,
        input.variants?.length
          ? { ...result, metadata: { ...result.metadata, variants: input.variants } }
          : result,
        trx
      )
      return {
        assetId: input.assetId,
        assetVersionId: input.assetVersionId,
        coverage: partial ? ('partial' as const) : ('complete' as const),
        text: input.text,
        empty: input.text.length === 0,
      }
    })
  }

  /**
   * The stored voice transcript of one asset version, or `null` when there is none. Access is
   * NOT decided here: the caller has run the transcription access check for this version.
   * `complete` is true only for a transcript stored as complete whose text still matches its
   * stored hash; a stored partial transcript is returned as not complete.
   */
  async readStoredAudioTranscript(input: { tenantId: string; assetVersionId: string }): Promise<{
    text: string
    language: string | null
    complete: boolean
    metadata: Record<string, unknown>
  } | null> {
    const row = await this.db
      .selectFrom('asset_text as t')
      .innerJoin('asset_versions as v', 'v.id', 't.asset_version_id')
      .innerJoin('assets as a', 'a.id', 'v.asset_id')
      .select(['t.text_plain', 't.coverage_status', 't.content_hash', 't.metadata_json'])
      .where('t.asset_version_id', '=', input.assetVersionId)
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('v.deleted_at', 'is', null)
      .executeTakeFirst()
    const metadata = (row?.metadata_json ?? null) as Record<string, unknown> | null
    if (!row || !metadata || metadata.provenance !== 'voice_input.transcription') return null
    const complete =
      row.coverage_status === 'complete_for_request' &&
      metadata.coverage_status === 'complete_for_request' &&
      metadata.output_truncated !== true &&
      (!metadata.asset_version_id || metadata.asset_version_id === input.assetVersionId) &&
      row.content_hash === createHash('sha256').update(row.text_plain, 'utf8').digest('hex')
    return {
      text: row.text_plain,
      language: typeof metadata.language === 'string' ? metadata.language : null,
      complete,
      metadata,
    }
  }

  /** Current complete transcript on this recording or an identical recording of this owner. */
  async findAudioPresentationTranscript(input: {
    tenantId: string
    userId: string
    assetId: string
    mailbox_access?: PreparedObjectMailboxAccess
  }): Promise<{
    status: 'checked' | 'unavailable'
    source: (DuplicateAssetMatch & { asset_version_id: string; model: string | null }) | null
  }> {
    const target = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select(['a.id', 'a.title', 'a.original_filename', 'av.id as asset_version_id', 'av.checksum', 'av.size_bytes'])
      .where('a.id', '=', input.assetId)
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.owner_id', '=', input.userId)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where('av.status', 'in', ['uploaded', 'ready'])
      .$call(this.scopeAssetLookup('a', input.mailbox_access))
      .executeTakeFirst()
    if (!target) return { status: 'checked', source: null }
    if (!/^[a-f0-9]{64}$/i.test(target.checksum ?? '') || target.size_bytes == null) {
      const own = await this.readPresentationTranscriptRow(input, target.asset_version_id)
      return own
        ? { status: 'checked', source: own }
        : { status: 'unavailable', source: null }
    }

    const index = await sql<{ present: boolean }>`SELECT to_regclass(
      'public.idx_asset_versions_checksum_size'
    ) IS NOT NULL AS present`.execute(this.db)
    if (!index.rows[0]?.present) {
      // The recording's own transcript remains a direct primary-key lookup; only cross-asset
      // reuse depends on the content index.
      const own = await this.readPresentationTranscriptRow(input, target.asset_version_id)
      if (own) return { status: 'checked', source: own }
      return { status: 'unavailable', source: null }
    }

    const matchingVersions = this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as v', (join) =>
        join.onRef('v.asset_id', '=', 'a.id').onRef('v.version_number', '=', 'a.current_version')
      )
      .select([
        'a.id as asset_id',
        'a.title as title',
        'a.original_filename as original_filename',
        'a.created_at as uploaded_at',
        'v.id as asset_version_id',
        'v.checksum as checksum',
        'v.size_bytes as size_bytes',
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.owner_id', '=', input.userId)
      .where('a.deleted_at', 'is', null)
      .where('v.deleted_at', 'is', null)
      .where('v.status', 'not in', ['failed', 'deleted'])
      .where('v.size_bytes', '=', target.size_bytes)
      .where('v.checksum', '=', target.checksum)
      .$call(this.scopeAssetLookup('a', input.mailbox_access))

    const rows = await sql<{
      asset_id: string
      title: string | null
      original_filename: string
      uploaded_at: Date
      asset_version_id: string
      checksum: string
      size_bytes: number | null
      text: string
      coverage_status: string
      content_hash: string | null
      metadata: Record<string, unknown> | null
      transcript_created_at: Date
    }>`
      WITH matching_versions AS MATERIALIZED (${matchingVersions})
      SELECT v.asset_id, v.title, v.original_filename, v.uploaded_at,
             v.asset_version_id, v.checksum, v.size_bytes,
             t.text_plain AS text, t.coverage_status, t.content_hash,
             t.metadata_json AS metadata, t.created_at AS transcript_created_at
      FROM matching_versions AS v
      JOIN public.asset_text AS t ON t.asset_version_id = v.asset_version_id
      WHERE t.coverage_status IN ('complete_for_request', 'complete')
        AND t.metadata_json ->> 'provenance' = 'voice_input.transcription'
      ORDER BY v.uploaded_at DESC, v.asset_id DESC
    `.execute(this.db).then((result) => result.rows)

    for (const row of rows) {
      const metadata = (row.metadata ?? null) as Record<string, unknown> | null
      if (
        !metadata ||
        metadata.provenance !== 'voice_input.transcription' ||
        row.coverage_status !== 'complete_for_request' ||
        metadata.coverage_status !== 'complete_for_request' ||
        metadata.output_truncated === true ||
        (metadata.asset_version_id && metadata.asset_version_id !== row.asset_version_id) ||
        row.content_hash !== createHash('sha256').update(row.text, 'utf8').digest('hex')
      ) {
        continue
      }
      return {
        status: 'checked',
        source: {
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
          name: row.title?.trim() || row.original_filename,
          uploaded_at: row.transcript_created_at.toISOString(),
          mime: null,
          size_bytes: Number(row.size_bytes ?? 0),
          confidence: 'exact',
          model:
            typeof metadata.model_used === 'string'
              ? metadata.model_used
              : typeof metadata.model === 'string'
                ? metadata.model
                : null,
        },
      }
    }
    return { status: 'checked', source: null }
  }

  async copyAudioPresentationTranscript(input: {
    tenantId: string
    userId: string
    sourceAssetId: string
    targetAssetId: string
  }): Promise<boolean> {
    let mailboxAccess: PreparedObjectMailboxAccess
    try {
      mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
        tenantId: input.tenantId,
        userId: input.userId,
      })
    } catch {
      throw new AssetNotFoundError()
    }
    const pair = await this.db
      .selectFrom('assets as source')
      .innerJoin('asset_versions as source_version', (join) =>
        join
          .onRef('source_version.asset_id', '=', 'source.id')
          .onRef('source_version.version_number', '=', 'source.current_version')
      )
      .innerJoin('assets as target', (join) =>
        join.onRef('target.tenant_id', '=', 'source.tenant_id')
      )
      .innerJoin('asset_versions as target_version', (join) =>
        join
          .onRef('target_version.asset_id', '=', 'target.id')
          .onRef('target_version.version_number', '=', 'target.current_version')
      )
      .select([
        'source_version.id as source_version_id',
        'target_version.id as target_version_id',
        'source_version.checksum as source_checksum',
        'target_version.checksum as target_checksum',
        'source_version.size_bytes as source_size',
        'target_version.size_bytes as target_size',
      ])
      .where('source.id', '=', input.sourceAssetId)
      .where('target.id', '=', input.targetAssetId)
      .where('source.tenant_id', '=', input.tenantId)
      .where('target.tenant_id', '=', input.tenantId)
      .where('source.owner_id', '=', input.userId)
      .where('target.owner_id', '=', input.userId)
      .where('source.deleted_at', 'is', null)
      .where('target.deleted_at', 'is', null)
      .where('source_version.deleted_at', 'is', null)
      .where('target_version.deleted_at', 'is', null)
      .where('source_version.status', 'in', ['uploaded', 'ready'])
      .where('target_version.status', 'in', ['uploaded', 'ready'])
      .$call(this.scopeAssetLookup('source', mailboxAccess))
      .$call(this.scopeAssetLookup('target', mailboxAccess))
      .executeTakeFirst()
    if (
      !pair ||
      !/^[a-f0-9]{64}$/i.test(pair.source_checksum ?? '') ||
      !/^[a-f0-9]{64}$/i.test(pair.target_checksum ?? '') ||
      pair.source_checksum !== pair.target_checksum ||
      pair.source_size !== pair.target_size
    ) {
      throw new AssetNotFoundError()
    }
    const source = await this.readStoredAudioTranscript({
      tenantId: input.tenantId,
      assetVersionId: pair.source_version_id,
    })
    if (!source?.complete) throw new AssetNotFoundError()
    const metadata = source.metadata
    await this.persistAudioTranscript({
      tenantId: input.tenantId,
      userId: input.userId,
      assetId: input.targetAssetId,
      assetVersionId: pair.target_version_id,
      text: source.text,
      language: source.language,
      provider: typeof metadata.provider === 'string' ? metadata.provider : 'reused',
      model:
        typeof metadata.model_used === 'string'
          ? metadata.model_used
          : typeof metadata.model === 'string'
            ? metadata.model
            : 'reused',
      selectedModel:
        typeof metadata.selected_model === 'string' ? metadata.selected_model : undefined,
      variants: Array.isArray(metadata.variants)
        ? (metadata.variants as Array<Record<string, unknown>>)
        : undefined,
      requestId: null,
      startedAt: new Date(),
      coverage: 'complete',
      longAudio:
        typeof metadata.duration_seconds === 'number' &&
        Array.isArray(metadata.segments)
          ? {
              durationSeconds: metadata.duration_seconds,
              segments: metadata.segments as Array<{
                index: number
                from_seconds: number
                to_seconds: number
                status: 'ok' | 'missing'
              }>,
              missingRanges: [],
            }
          : undefined,
    })
    return true
  }

  private async readPresentationTranscriptRow(
    input: {
      tenantId: string
      userId: string
      mailbox_access?: PreparedObjectMailboxAccess
    },
    assetVersionId: string
  ): Promise<(DuplicateAssetMatch & { asset_version_id: string; model: string | null }) | null> {
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .innerJoin('asset_text as t', 't.asset_version_id', 'av.id')
      .select([
        'a.id as asset_id',
        'a.title as title',
        'a.original_filename as original_filename',
        't.created_at as transcript_created_at',
        'av.id as asset_version_id',
        'av.size_bytes as size_bytes',
        'av.mime as mime',
        't.text_plain as text',
        't.coverage_status as coverage_status',
        't.content_hash as content_hash',
        't.metadata_json as metadata',
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.owner_id', '=', input.userId)
      .where('av.id', '=', assetVersionId)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('a', input.mailbox_access))
      .executeTakeFirst()
    const metadata = (row?.metadata ?? null) as Record<string, unknown> | null
    if (
      !row ||
      !metadata ||
      metadata.provenance !== 'voice_input.transcription' ||
      row.coverage_status !== 'complete_for_request' ||
      metadata.coverage_status !== 'complete_for_request' ||
      metadata.output_truncated === true ||
      row.content_hash !== createHash('sha256').update(row.text, 'utf8').digest('hex')
    ) {
      return null
    }
    return {
      asset_id: row.asset_id,
      asset_version_id: row.asset_version_id,
      name: row.title?.trim() || row.original_filename,
      uploaded_at: row.transcript_created_at.toISOString(),
      mime: row.mime,
      size_bytes: Number(row.size_bytes ?? 0),
      confidence: 'exact',
      model:
        typeof metadata.model_used === 'string'
          ? metadata.model_used
          : typeof metadata.model === 'string'
            ? metadata.model
            : null,
    }
  }

  /**
   * # Files derived from a recording, in the DAM
   *
   * The complete transcript, every cut piece of audio and every piece's transcript are ordinary
   * DAM assets of the recording's owner. They use the DAM's existing mechanisms only:
   * - derived-from: `asset_sources` with `source_provider = 'sara'`, `source_parent_type =
   *   'asset'`, `source_parent_id` = the recording (the mechanism generated reports use);
   * - grouping: `asset_folders` / `asset_folder_map` — the transcript in the root folder
   *   "Audio-Transkripte", the pieces in a sub-folder "<recording> – Abschnitte (<short id>)"
   *   of their own recording below it;
   * - no background work: created like renderer outputs (no post-upload jobs) and, in addition,
   *   without prepared-object registration and knowledge refresh. The recording's own
   *   `asset_text` stays the one searchable copy of the transcript.
   *
   * ## Work capture recordings
   *
   * A Work capture recording is private to its owner through `work_capture_id`. Its derived
   * files join the SAME capture (`work_capture_id`, no media slot,
   * `work_capture_derived_from_asset_id` = the recording), so they are private exactly like the
   * recording: owner only, never part of a handover (a grant needs a slot), kept and restored
   * with the capture and purged with it. Three things differ from other recordings:
   * - no `asset_sources` row — the capture purge treats provenance rows as a blocker; the key is
   *   kept in `asset_versions.metadata.audio_derived_key` and found through the link column;
   * - the pieces go into the neutral folder "Eingangskorb – Abschnitte" (see
   *   `AUDIO_CAPTURE_SEGMENT_FOLDER`), their file names start with the recording's short id;
   * - a derived file is not an attachment: every reader of "the attachments of a capture" asks
   *   for `work_capture_slot_id IS NOT NULL`.
   * Nothing is derived from a file that is itself derived (`null`).
   */
  private async loadAudioDerivationParent(input: {
    tenantId: string
    userId: string
    audioAssetId: string
  }): Promise<{ name: string; captureId: string | null } | null> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== input.tenantId || context.userId !== input.userId)
      throw new AssetNotFoundError()
    const parent = await this.db
      .selectFrom('assets')
      .select([
        'title',
        'original_filename',
        'work_capture_id',
        'work_capture_slot_id',
        'no_ai_usage',
        mailAttachmentAssetFlag('assets.id', input.tenantId).as('from_mail'),
      ])
      .where('id', '=', input.audioAssetId)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_id', '=', input.userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!parent) throw new AssetNotFoundError()
    if (parent.no_ai_usage) return null
    // A capture asset without a slot is a derived file, not a recording.
    if (parent.work_capture_id && !parent.work_capture_slot_id) return null
    return {
      // The pieces folder is visible to the whole workspace, a file from a mail is not.
      name: parent.from_mail
        ? 'Mailanhang'
        : (parent.title || titleFromFilename(parent.original_filename)).trim(),
      captureId: parent.work_capture_id ?? null,
    }
  }

  /** Stored, not deleted derived files of a capture recording, with their keys. */
  private captureAudioDerivedQuery(
    tenantId: string,
    audioAssetId: string,
    db: Kysely<Database> | Transaction<Database> = this.db
  ) {
    return db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.work_capture_derived_from_asset_id', '=', audioAssetId)
  }

  private async ensureAudioDerivedFolder(
    tenantId: string,
    actorId: string,
    name: string,
    parentId: string | null
  ): Promise<string> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:audio-derived-folder:${parentId ?? 'root'}:${name.toLowerCase()}`}, 0))`.execute(
        trx
      )
      const existing = await trx
        .selectFrom('asset_folders')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('parent_id', parentId ? '=' : 'is', parentId)
        .where(sql<boolean>`lower(name) = lower(${name})`)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (existing) return existing.id
      return (
        await trx
          .insertInto('asset_folders')
          .values({ tenant_id: tenantId, parent_id: parentId, name, created_by: actorId })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    })
  }

  /** The pieces folder that already holds stored pieces of this recording, if there is one. */
  private async findAudioSegmentFolder(
    tenantId: string,
    audioAssetId: string,
    rootFolderId: string
  ): Promise<string | null> {
    const row = await this.db
      .selectFrom('asset_folder_map as afm')
      .innerJoin('asset_folders as af', 'af.id', 'afm.folder_id')
      .innerJoin('assets as a', 'a.id', 'afm.asset_id')
      .innerJoin('asset_sources as asrc', 'asrc.asset_id', 'a.id')
      .select(['af.id as folder_id'])
      .where('af.tenant_id', '=', tenantId)
      .where('af.parent_id', '=', rootFolderId)
      .where('af.deleted_at', 'is', null)
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .where('asrc.source_provider', '=', 'sara')
      .where('asrc.source_parent_type', '=', 'asset')
      .where('asrc.source_parent_id', '=', audioAssetId)
      .where('asrc.source_object_id', 'like', `${AUDIO_DERIVED_SOURCE_PREFIX}:%:segment:%`)
      .orderBy('a.created_at', 'asc')
      .limit(1)
      .executeTakeFirst()
    return row?.folder_id ?? null
  }

  /** The derived files of one recording version that are stored and not deleted. */
  async listAudioDerivedAssets(input: {
    tenantId: string
    userId: string
    audioAssetId: string
    audioVersionId: string
  }): Promise<
    Array<{
      key: string
      asset_id: string
      asset_version_id: string
      mime: string
      storage_bucket: string
      storage_path: string
    }>
  > {
    const parent = await this.loadAudioDerivationParent(input)
    if (!parent) return []
    const prefix = `${AUDIO_DERIVED_SOURCE_PREFIX}:${input.audioVersionId}:`
    if (parent.captureId) {
      const keyOf = sql<string>`av.metadata ->> ${sql.lit(AUDIO_CAPTURE_DERIVED_KEY_FIELD)}`
      const captureRows = await this.captureAudioDerivedQuery(input.tenantId, input.audioAssetId)
        .select([
          keyOf.as('derived_key'),
          'a.id as asset_id',
          'av.id as asset_version_id',
          'av.mime',
          'av.storage_bucket',
          'av.storage_path',
        ])
        .where('av.deleted_at', 'is', null)
        .where(sql<boolean>`${keyOf} like ${`${prefix}%`}`)
        .orderBy('a.created_at', 'asc')
        .execute()
      return captureRows.map((row) => ({
        key: row.derived_key.slice(prefix.length),
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
        mime: row.mime,
        storage_bucket: row.storage_bucket,
        storage_path: row.storage_path,
      }))
    }
    const rows = await this.db
      .selectFrom('asset_sources as asrc')
      .innerJoin('assets as a', 'a.id', 'asrc.asset_id')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select([
        'asrc.source_object_id',
        'a.id as asset_id',
        'av.id as asset_version_id',
        'av.mime',
        'av.storage_bucket',
        'av.storage_path',
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where('asrc.source_provider', '=', 'sara')
      .where('asrc.source_parent_type', '=', 'asset')
      .where('asrc.source_parent_id', '=', input.audioAssetId)
      .where('asrc.source_object_id', 'like', `${prefix}%`)
      .orderBy('a.created_at', 'asc')
      .execute()
    return rows.map((row) => ({
      key: row.source_object_id.slice(prefix.length),
      asset_id: row.asset_id,
      asset_version_id: row.asset_version_id,
      mime: row.mime,
      storage_bucket: row.storage_bucket,
      storage_path: row.storage_path,
    }))
  }

  /** The text of one derived text file (a piece's transcript). */
  async readAudioDerivedText(input: {
    storage_bucket: string
    storage_path: string
  }): Promise<string | null> {
    const download = await getSupabaseServiceClient()
      .storage.from(input.storage_bucket)
      .download(input.storage_path)
    if (download.error || !download.data) return null
    return Buffer.from(await download.data.arrayBuffer()).toString('utf8')
  }

  /**
   * Replace the bytes of a derived file on its existing DAM asset. A transcript refresh is a new
   * immutable asset version: the asset id, provenance link, folder placement and prior bytes stay
   * available while the current version advances atomically.
   */
  private async replaceAudioDerivedAssetVersion(input: {
    tenantId: string
    userId: string
    assetId: string
    folderId: string
    filename: string
    mime: string
    bytes: Buffer
    capture?: { captureId: string; audioAssetId: string }
  }): Promise<{ asset_id: string; folder_id: string; reused: false }> {
    const filename = normalizeFilename(input.filename)
    const mime = input.mime || 'application/octet-stream'
    const size = input.bytes.byteLength
    const checksum = createHash('sha256').update(input.bytes).digest('hex')
    this.validateFilePolicy(filename, mime, Math.max(1, size))
    await this.ensureBucketExists()

    let createdStoragePath: string | null = null
    try {
      await this.db.transaction().execute(async (trx) => {
        if (input.capture) {
          const capture = await trx
            .selectFrom('work_capture')
            .select('id')
            .where('id', '=', input.capture.captureId)
            .where('tenant_id', '=', input.tenantId)
            .where('owner_user_id', '=', input.userId)
            .where('deleted_at', 'is', null)
            .forUpdate()
            .executeTakeFirst()
          const recording = capture
            ? await trx
                .selectFrom('assets')
                .select('id')
                .where('id', '=', input.capture.audioAssetId)
                .where('tenant_id', '=', input.tenantId)
                .where('owner_id', '=', input.userId)
                .where('work_capture_id', '=', input.capture.captureId)
                .where('work_capture_slot_id', 'is not', null)
                .where('work_capture_derived_from_asset_id', 'is', null)
                .where('processing_authorized_at', 'is not', null)
                .where('no_ai_usage', '=', false)
                .where('deleted_at', 'is', null)
                .forUpdate()
                .executeTakeFirst()
            : undefined
          if (!capture || !recording) throw new AssetNotFoundError()
        }
        const current = await trx
          .selectFrom('assets as a')
          .innerJoin('asset_versions as av', (join) =>
            join
              .onRef('av.asset_id', '=', 'a.id')
              .onRef('av.version_number', '=', 'a.current_version')
          )
          .select(['a.id as asset_id', 'a.current_version', 'av.metadata'])
          .where('a.id', '=', input.assetId)
          .where('a.tenant_id', '=', input.tenantId)
          .where('a.owner_id', '=', input.userId)
          .where('a.deleted_at', 'is', null)
          .where('av.deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()
        if (!current) throw new AssetNotFoundError()

        const maxVersion = await trx
          .selectFrom('asset_versions')
          .select(({ fn }) => fn.max<number>('version_number').as('max_version'))
          .where('asset_id', '=', input.assetId)
          .executeTakeFirst()
        const versionNumber = Number(maxVersion?.max_version ?? current.current_version) + 1
        const storagePath = this.buildStoragePath(
          input.tenantId,
          input.assetId,
          versionNumber,
          filename
        )
        const uploaded = await getSupabaseServiceClient()
          .storage.from(ASSET_BUCKET)
          .upload(storagePath, input.bytes, { contentType: mime, upsert: false })
        if (uploaded.error) {
          throw new Error(uploaded.error.message || 'Failed to upload derived asset version')
        }
        createdStoragePath = storagePath

        const now = new Date()
        const version = await trx
          .insertInto('asset_versions')
          .values({
            asset_id: input.assetId,
            version_number: versionNumber,
            storage_bucket: ASSET_BUCKET,
            storage_path: storagePath,
            filename,
            mime,
            size_bytes: size,
            checksum,
            metadata: {
              ...(current.metadata && typeof current.metadata === 'object' ? current.metadata : {}),
              source: AUDIO_DERIVED_AUDIT_SOURCE,
            },
            status: 'ready',
            created_by: input.userId,
            created_at: now,
            updated_at: now,
          })
          .returning('id')
          .executeTakeFirstOrThrow()

        await trx
          .updateTable('assets')
          .set({
            current_version: versionNumber,
            original_filename: filename,
            mime,
            size_bytes: size,
            status: 'ready',
            updated_at: now,
          })
          .where('id', '=', input.assetId)
          .where('tenant_id', '=', input.tenantId)
          .where('owner_id', '=', input.userId)
          .where('deleted_at', 'is', null)
          .execute()

        await this.insertAuditLog(
          {
            tenant_id: input.tenantId,
            asset_id: input.assetId,
            asset_version_id: version.id,
            action: 'version_create',
            actor_id: input.userId,
            actor_type: 'system',
            metadata: {
              operation: 'audio_transcription_derived_replace',
              filename,
              checksum,
              size_bytes: size,
            },
          },
          trx
        )
      })
    } catch (error) {
      if (createdStoragePath) {
        await getSupabaseServiceClient()
          .storage.from(ASSET_BUCKET)
          .remove([createdStoragePath])
          .catch(() => undefined)
      }
      throw error
    }

    return { asset_id: input.assetId, folder_id: input.folderId, reused: false }
  }

  /**
   * Stores one derived file of a recording. `key` identifies it within the recording version
   * (`transcript`, `segment:<from_ms>-<to_ms>:audio|text`). An existing file with the same key
   * is kept (`replace: false`, the pieces) or replaced by a new asset version (`replace: true`,
   * the transcript on a later complete run). Returns `null` when nothing may be
   * derived from the file (AI use switched off, or the file is itself a derived file).
   */
  async storeAudioDerivedAsset(input: {
    tenantId: string
    userId: string
    audioAssetId: string
    audioVersionId: string
    key: string
    /** `transcript` goes to "Audio-Transkripte", `segment` to the recording's own pieces folder. */
    placement: 'transcript' | 'segment'
    filename: string
    mime: string
    bytes: Buffer
    description: string
    replace?: boolean
  }): Promise<{ asset_id: string; folder_id: string; reused: boolean } | null> {
    const parent = await this.loadAudioDerivationParent(input)
    if (!parent) return null
    const rootFolderId = await this.ensureAudioDerivedFolder(
      input.tenantId,
      input.userId,
      AUDIO_TRANSCRIPT_ROOT_FOLDER,
      null
    )
    if (parent.captureId) {
      return this.storeCaptureAudioDerivedAsset(input, parent.captureId, rootFolderId)
    }
    // A recording whose pieces were stored before the folder name carried the asset id keeps the
    // folder its pieces are in; resume itself never depended on the folder (pieces are found by
    // their `asset_sources` key), this only keeps one recording in one folder.
    const folderId =
      input.placement === 'transcript'
        ? rootFolderId
        : ((await this.findAudioSegmentFolder(input.tenantId, input.audioAssetId, rootFolderId)) ??
          (await this.ensureAudioDerivedFolder(
            input.tenantId,
            input.userId,
            audioSegmentFolderName(parent.name, input.audioAssetId),
            rootFolderId
          )))
    const sourceObjectId = `${AUDIO_DERIVED_SOURCE_PREFIX}:${input.audioVersionId}:${input.key}`
    const existing = await this.db
      .selectFrom('asset_sources as asrc')
      .innerJoin('assets as a', 'a.id', 'asrc.asset_id')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select(['a.id as asset_id'])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.owner_id', '=', input.userId)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where('asrc.source_provider', '=', 'sara')
      .where('asrc.source_parent_id', '=', input.audioAssetId)
      .where('asrc.source_object_id', '=', sourceObjectId)
      .execute()
    if (existing.length > 0)
      await this.copyMailLinks(input.tenantId, input.audioAssetId, existing[0]!.asset_id)
    if (existing.length > 0 && !input.replace) {
      return { asset_id: existing[0]!.asset_id, folder_id: folderId, reused: true }
    }
    if (existing.length > 0) {
      return this.replaceAudioDerivedAssetVersion({
        tenantId: input.tenantId,
        userId: input.userId,
        assetId: existing[0]!.asset_id,
        folderId,
        filename: input.filename,
        mime: input.mime,
        bytes: input.bytes,
      })
    }
    const created = await this.createGeneratedAssetFromBufferInternal(
      {
        tenant_id: input.tenantId,
        // Owner and tenant of the recording: the derived file is visible exactly where it is.
        owner_id: input.userId,
        actor_id: input.userId,
        actor_type: 'system',
        filename: input.filename,
        // The file name as written (umlauts, both extensions); the stored name is ASCII-only.
        title: input.filename,
        mime: input.mime,
        bytes: input.bytes,
        description: input.description,
        // Regenerated from the recording, never edited by hand; removed together with it.
        read_only: true,
        no_ai_usage: false,
        audit_source: AUDIO_DERIVED_AUDIT_SOURCE,
        mail_links_of: input.audioAssetId,
      },
      true,
      true
    )
    await this.db
      .insertInto('asset_sources')
      .values({
        asset_id: created.asset_id,
        source_provider: 'sara',
        source_account_id: null,
        source_object_id: sourceObjectId,
        source_parent_type: 'asset',
        source_parent_id: input.audioAssetId,
      })
      .execute()
    await this.db
      .insertInto('asset_folder_map')
      .values({ asset_id: created.asset_id, folder_id: folderId })
      .onConflict((oc) => oc.columns(['asset_id', 'folder_id']).doNothing())
      .execute()
    return { asset_id: created.asset_id, folder_id: folderId, reused: false }
  }

  /**
   * A derived file is never more open than its recording: it hangs on the same mails, in the same
   * way, so the mailbox check and a block of one of these mails reach it like the recording.
   */
  private async copyMailLinks(
    tenantId: string,
    recordingId: string,
    derivedId: string,
    db: Kysely<Database> | Transaction<Database> = this.db
  ) {
    await sql`
      INSERT INTO public.asset_sources (asset_id, source_provider, source_object_id, source_parent_type, source_parent_id)
      SELECT ${derivedId}::uuid, 'sara', ${`${AUDIO_DERIVED_SOURCE_PREFIX}_mail:${derivedId}:`} || COALESCE(mail.id::text, ''), mail.type, mail.id
      FROM (
        SELECT 'email_attachment' AS type, id FROM public.email_attachment
        WHERE tenant_id = ${tenantId}::uuid AND asset_id = ${recordingId}::uuid
        UNION SELECT source_parent_type, source_parent_id FROM public.asset_sources
        WHERE asset_id = ${recordingId}::uuid AND source_parent_type IN ('email_message', 'email_attachment', 'email_thread')
      ) mail ON CONFLICT DO NOTHING`.execute(db)
    await sql`
      INSERT INTO public.asset_entity_links (asset_id, entity_type, entity_id)
      SELECT ${derivedId}::uuid, entity_type, entity_id FROM public.asset_entity_links
      WHERE asset_id = ${recordingId}::uuid AND entity_type IN ('email_message', 'email_thread')
      ON CONFLICT DO NOTHING`.execute(db)
  }

  /**
   * The Work capture variant of `storeAudioDerivedAsset`: the file joins the recording's capture
   * (see "Work capture recordings" above). The database guard refuses the insert unless the
   * capture is the caller's and not in the trash and the recording is an attachment of it that
   * the owner has released for processing — so a withdrawn consent stores nothing more.
   */
  private async storeCaptureAudioDerivedAsset(
    input: {
      tenantId: string
      userId: string
      audioAssetId: string
      audioVersionId: string
      key: string
      placement: 'transcript' | 'segment'
      filename: string
      mime: string
      bytes: Buffer
      description: string
      replace?: boolean
    },
    captureId: string,
    rootFolderId: string
  ): Promise<{ asset_id: string; folder_id: string; reused: boolean }> {
    const folderId =
      input.placement === 'transcript'
        ? rootFolderId
        : await this.ensureAudioDerivedFolder(
            input.tenantId,
            input.userId,
            AUDIO_CAPTURE_SEGMENT_FOLDER,
            rootFolderId
          )
    const derivedKey = `${AUDIO_DERIVED_SOURCE_PREFIX}:${input.audioVersionId}:${input.key}`
    const existing = await this.captureAudioDerivedQuery(input.tenantId, input.audioAssetId)
      .select(['a.id as asset_id'])
      .where('a.owner_id', '=', input.userId)
      .where(
        sql<boolean>`av.metadata ->> ${sql.lit(AUDIO_CAPTURE_DERIVED_KEY_FIELD)} = ${derivedKey}`
      )
      .execute()
    if (existing.length > 0 && !input.replace) {
      return { asset_id: existing[0]!.asset_id, folder_id: folderId, reused: true }
    }
    if (existing.length > 0) {
      return this.replaceAudioDerivedAssetVersion({
        tenantId: input.tenantId,
        userId: input.userId,
        assetId: existing[0]!.asset_id,
        folderId,
        filename: input.filename,
        mime: input.mime,
        bytes: input.bytes,
        capture: { captureId, audioAssetId: input.audioAssetId },
      })
    }
    const created = await this.createGeneratedAssetFromBufferInternal(
      {
        tenant_id: input.tenantId,
        owner_id: input.userId,
        actor_id: input.userId,
        actor_type: 'system',
        filename:
          input.placement === 'segment'
            ? captureSegmentFilename(input.filename, input.audioAssetId)
            : input.filename,
        mime: input.mime,
        bytes: input.bytes,
        description: input.description,
        read_only: true,
        no_ai_usage: false,
        audit_source: AUDIO_DERIVED_AUDIT_SOURCE,
        work_capture_derived: {
          capture_id: captureId,
          from_asset_id: input.audioAssetId,
          key: derivedKey,
        },
      },
      true,
      true
    )
    await this.db
      .insertInto('asset_folder_map')
      .values({ asset_id: created.asset_id, folder_id: folderId })
      .onConflict((oc) => oc.columns(['asset_id', 'folder_id']).doNothing())
      .execute()
    return { asset_id: created.asset_id, folder_id: folderId, reused: false }
  }

  /** The stored, not deleted files derived from any version of a recording. */
  private async audioDerivedAssetIds(
    tenantId: string,
    audioAssetId: string,
    isWorkCapture: boolean,
    db: Kysely<Database> | Transaction<Database> = this.db
  ) {
    const rows = isWorkCapture
      ? await this.captureAudioDerivedQuery(tenantId, audioAssetId, db)
          .select(['a.id as asset_id'])
          .execute()
      : await db
          .selectFrom('asset_sources as asrc')
          .innerJoin('assets as a', 'a.id', 'asrc.asset_id')
          .select(['a.id as asset_id'])
          .where('a.tenant_id', '=', tenantId)
          .where('a.deleted_at', 'is', null)
          .where('asrc.source_provider', '=', 'sara')
          .where('asrc.source_parent_type', '=', 'asset')
          .where('asrc.source_parent_id', '=', audioAssetId)
          .where('asrc.source_object_id', 'like', `${AUDIO_DERIVED_SOURCE_PREFIX}:%`)
          .execute()
    return rows.map((row) => row.asset_id)
  }

  private async softDeleteDerivedAssetRows(tenantId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) return
    const now = new Date()
    await this.db
      .updateTable('assets')
      .set({ status: 'deleted', deleted_at: now, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', assetIds)
      .where('deleted_at', 'is', null)
      .execute()
    await this.db
      .updateTable('asset_versions')
      .set({ status: 'deleted', deleted_at: now })
      .where('asset_id', 'in', assetIds)
      .where('deleted_at', 'is', null)
      .execute()
  }

  /**
   * The DAM itself has no parent/child deletion: a derived asset is an asset of its own. So that
   * deleting a recording leaves no loose pieces behind, its derived files are soft-deleted with
   * it, and a pieces folder that is empty afterwards is soft-deleted too.
   */
  private async softDeleteAudioDerivedAssets(
    tenantId: string,
    audioAssetId: string,
    isWorkCapture = false
  ) {
    const assetIds = await this.audioDerivedAssetIds(tenantId, audioAssetId, isWorkCapture)
    if (assetIds.length === 0) return
    if (isWorkCapture) {
      // The shared capture pieces folder stays: other members' files in it are invisible here,
      // so "empty" cannot be decided from this context.
      await this.softDeleteDerivedAssetRows(tenantId, assetIds)
      return
    }
    const folders = await this.db
      .selectFrom('asset_folder_map as afm')
      .innerJoin('asset_folders as af', 'af.id', 'afm.folder_id')
      .select(['af.id'])
      .distinct()
      .where('afm.asset_id', 'in', assetIds)
      .where('af.tenant_id', '=', tenantId)
      .where('af.parent_id', 'is not', null)
      .where('af.deleted_at', 'is', null)
      .execute()
    await this.softDeleteDerivedAssetRows(tenantId, assetIds)
    for (const folder of folders) {
      const remaining = await this.db
        .selectFrom('asset_folder_map as afm')
        .innerJoin('assets as a', 'a.id', 'afm.asset_id')
        .select(['a.id'])
        .where('afm.folder_id', '=', folder.id)
        .where('a.deleted_at', 'is', null)
        .limit(1)
        .executeTakeFirst()
      if (!remaining) {
        await this.db
          .updateTable('asset_folders')
          .set({ deleted_at: new Date(), updated_at: new Date() })
          .where('id', '=', folder.id)
          .where('tenant_id', '=', tenantId)
          .execute()
      }
    }
  }

  async getWorkCaptureMediaContext(input: { tenantId: string; userId: string; assetId: string }) {
    if (
      getDatabaseTenantContext()?.userId !== input.userId ||
      getDatabaseTenantContext()?.tenantId !== input.tenantId
    )
      throw new AssetNotFoundError()
    const asset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('id', '=', input.assetId)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_id', '=', input.userId)
      .where('work_capture_id', 'is not', null)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!asset) throw new AssetNotFoundError()
    const base = { assetId: asset.id, captureId: asset.work_capture_id!, mime: asset.mime }
    if (!asset.processing_authorized_at || asset.no_ai_usage)
      return {
        ...base,
        state: 'not_authorized' as const,
        coverage: 'unavailable' as const,
        text: null,
      }
    const version = await this.db
      .selectFrom('asset_versions')
      .select(['id', 'filename', 'mime'])
      .where('asset_id', '=', asset.id)
      .where('version_number', '=', asset.current_version)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!version)
      return {
        ...base,
        state: 'unavailable' as const,
        coverage: 'unavailable' as const,
        text: null,
      }
    const text = await this.db
      .selectFrom('asset_text')
      .selectAll()
      .where('asset_version_id', '=', version.id)
      .executeTakeFirst()
    const attempt = await this.db
      .selectFrom('asset_text_extraction_attempt')
      .selectAll()
      .where('asset_version_id', '=', version.id)
      .where('tenant_id', '=', input.tenantId)
      // Reuse the exact promoted producer; a later skipped/failed retry is not its provenance.
      .where('source', '=', text?.text_source ?? 'unknown')
      .where('char_count', '=', Number(text?.char_count ?? 0))
      // The attempt holds the promoted metadata without the text-bearing `variants`; rows written
      // before that separation hold it with them.
      .where(
        sql<boolean>`(metadata = ${JSON.stringify(withoutTranscriptVariants(text?.metadata_json ?? {}))}::jsonb OR metadata = ${JSON.stringify(text?.metadata_json ?? {})}::jsonb)`
      )
      .orderBy('finished_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    if (!text || !attempt)
      return {
        ...base,
        assetVersionId: version.id,
        state: resolveAssetTextExtractionSupport({ mime: version.mime, filename: version.filename })
          .supported
          ? ('not_ready' as const)
          : ('unavailable' as const),
        coverage: 'unavailable' as const,
        text: null,
      }
    const warnings = Array.isArray(attempt.warnings_json) ? attempt.warnings_json : []
    const errors = Array.isArray(attempt.errors_json) ? attempt.errors_json : []
    const promoted = text.metadata_json || {}
    const attemptMetadata = attempt.metadata || {}
    const truncationFlag = (metadata: Record<string, unknown>): boolean =>
      Object.entries(metadata).some(
        ([key, value]) =>
          (/truncat|omitt|partial|incomplete/i.test(key) &&
            value !== false &&
            value !== null &&
            value !== 0 &&
            value !== '') ||
          (value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            truncationFlag(value as Record<string, unknown>))
      )
    const coverageMatches =
      ['complete_for_request', 'complete'].includes(text.coverage_status) &&
      attemptMetadata.coverage_status === text.coverage_status &&
      promoted.coverage_status === text.coverage_status
    const provenanceMatches =
      (promoted.provenance === 'voice_input.transcription' ||
        resolveAssetTextExtractionSupport({ mime: version.mime, filename: version.filename })
          .supported) &&
      // The per-model `variants` (compare mode) live only next to the transcript; the attempt is
      // stored without them. Everything else must be identical.
      JSON.stringify(withoutTranscriptVariants(promoted)) ===
        JSON.stringify(withoutTranscriptVariants(attemptMetadata)) &&
      text.text_source === attempt.source &&
      promoted.provenance === attemptMetadata.provenance &&
      promoted.request_id === attemptMetadata.request_id &&
      (!promoted.asset_version_id || promoted.asset_version_id === version.id) &&
      (!attemptMetadata.asset_version_id || attemptMetadata.asset_version_id === version.id) &&
      text.content_hash === createHash('sha256').update(text.text_plain, 'utf8').digest('hex') &&
      Number(text.char_count) === text.text_plain.length &&
      attempt.char_count === text.text_plain.length &&
      attemptMetadata.input_char_count === text.text_plain.length &&
      promoted.input_char_count === text.text_plain.length
    const pagesComplete =
      (attemptMetadata.total_pages === undefined ||
        attemptMetadata.covered_pages === attemptMetadata.total_pages) &&
      (attemptMetadata.worksheet_count === undefined ||
        attemptMetadata.extracted_worksheets === attemptMetadata.worksheet_count)
    const complete =
      coverageMatches &&
      provenanceMatches &&
      pagesComplete &&
      !truncationFlag(attemptMetadata) &&
      !truncationFlag(promoted) &&
      ((attempt.status === 'completed' && attempt.quality_state === 'usable') ||
        (attempt.status === 'completed_empty' &&
          attempt.metadata?.provenance === 'voice_input.transcription')) &&
      attempt.metadata?.output_truncated !== true &&
      warnings.length === 0 &&
      errors.length === 0 &&
      (text.text_plain.trim().length > 0 ||
        attempt.metadata?.provenance === 'voice_input.transcription')
    return {
      ...base,
      assetVersionId: version.id,
      state: complete ? ('ready' as const) : ('incomplete' as const),
      coverage: complete ? ('complete' as const) : ('partial' as const),
      text: text.text_plain,
      extraction: {
        provenance: attempt.metadata?.provenance ?? null,
        metadata: attempt.metadata,
        status: attempt.status,
        quality: attempt.quality_state,
        warnings,
        errors,
        pageCount: attempt.page_count,
      },
    }
  }

  /** Check every requested chat destination together, before replacing links or storing an upload. */
  private async assertChatLinkTargets(tenantId: string, userId: string, links?: EntityLinkInput[]) {
    const ids = [...new Set(links?.filter(link => link.entity_type === 'chat_thread')
      .map(link => link.entity_id.toLowerCase()))]
    if (!ids.length) return
    const threads = await this.db.selectFrom('chat_threads')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids)
      .where(chatThreadReadableBy('chat_threads', userId))
      .execute()
    if (threads.length !== ids.length) throw new AssetNotFoundError()
  }

  async initUpload(input: InitUploadInput): Promise<InitUploadResult> {
    if (Boolean(input.work_capture_id) !== Boolean(input.work_capture_slot_id))
      throw new ValidationError(
        'Capture and slot must be supplied together',
        'work_capture_slot_id'
      )
    await this.assertChatLinkTargets(input.tenant_id, input.owner_id, input.entity_links)
    const result = input.work_capture_id
      ? await this.db.transaction().execute((trx) => this.createUploadInScope(input, trx))
      : await this.createUploadInScope(input, this.db)
    if (!result) throw new AssetNotFoundError()
    return result
  }

  async resumeWorkCaptureUpload(input: InitUploadInput): Promise<InitUploadResult | null> {
    if (!input.work_capture_id || !input.work_capture_slot_id) return null
    return this.db.transaction().execute((trx) => this.createUploadInScope(input, trx, true))
  }

  private async createUploadInScope(
    input: InitUploadInput,
    executor: Kysely<Database> | Transaction<Database>,
    resumeOnly = false
  ): Promise<InitUploadResult | null> {
    const ceilingBytes = await this.uploadCeilingBytes(input.tenant_id, input.mime, input.filename)
    this.validateFilePolicy(input.filename, input.mime, input.size, ceilingBytes)
    let captureKind: 'file' | 'image' | 'voice' | null = null
    if (input.work_capture_id) {
      if (
        getDatabaseTenantContext()?.userId !== input.owner_id ||
        getDatabaseTenantContext()?.tenantId !== input.tenant_id ||
        input.entity_links?.length
      ) {
        throw new AssetNotFoundError()
      }
      const capture = await executor
        .selectFrom('work_capture')
        .select([
          'id',
          sql<string>`triage_status`.as('triage_status'),
          sql<unknown>`media_manifest`.as('media_manifest'),
        ])
        .where('id', '=', input.work_capture_id)
        .where('tenant_id', '=', input.tenant_id)
        .where('owner_user_id', '=', input.owner_id)
        .where('deleted_at', 'is', null)
        .where('state', '=', 'in_box')
        .forUpdate()
        .executeTakeFirst()
      if (!capture) throw new AssetNotFoundError()
      const manifest = Array.isArray(capture.media_manifest) ? capture.media_manifest : []
      const slot = manifest.find((entry: unknown): entry is { slot_id: string; kind: string } =>
        Boolean(
          entry &&
          typeof entry === 'object' &&
          'slot_id' in entry &&
          entry.slot_id === input.work_capture_slot_id
        )
      )
      if (!slot)
        throw new ValidationError('Capture media slot is not declared', 'work_capture_slot_id')
      captureKind = slot.kind as 'file' | 'image' | 'voice'
      const existing = await executor
        .selectFrom('assets as a')
        .innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
        .select([
          'a.id',
          'a.original_filename',
          'a.size_bytes',
          'a.mime',
          'v.id as version_id',
          'v.version_number',
          'v.storage_bucket',
          'v.storage_path',
          'v.status',
          'v.metadata',
        ])
        .where('a.tenant_id', '=', input.tenant_id)
        .where('a.owner_id', '=', input.owner_id)
        .where('a.work_capture_id', '=', input.work_capture_id)
        .where('a.work_capture_slot_id', '=', input.work_capture_slot_id!)
        .whereRef('v.version_number', '=', 'a.current_version')
        .where('a.deleted_at', 'is', null)
        .where('v.deleted_at', 'is', null)
        .executeTakeFirst()
      if (existing) {
        if (
          existing.original_filename !== normalizeFilename(input.filename) ||
          Number(existing.size_bytes) !== input.size ||
          normalizeMime(existing.mime) !== normalizeMime(input.mime)
        )
          throw new ConflictError('Capture slot is already bound to different file metadata')
        const done = existing.status !== 'uploading'
        let versionId = existing.version_id
        let versionNumber = existing.version_number
        let storagePath = existing.storage_path
        let supersededVersionId: string | undefined
        if (!done) {
          const info = await getSupabaseServiceClient()
            .storage.from(existing.storage_bucket)
            .info(existing.storage_path)
          if (info.data) {
            // A previous PUT may have stored bytes even when its response/finalize was lost.
            // Keep that version and object intact; a new immutable key also prevents an old
            // signed URL from changing the replacement after it has been finalized.
            versionNumber += 1
            storagePath = this.buildStoragePath(
              input.tenant_id,
              existing.id,
              versionNumber,
              normalizeFilename(input.filename)
            )
            const replacement = await executor
              .insertInto('asset_versions')
              .values({
                asset_id: existing.id,
                version_number: versionNumber,
                storage_bucket: existing.storage_bucket,
                storage_path: storagePath,
                filename: normalizeFilename(input.filename),
                mime: input.mime,
                size_bytes: input.size,
                status: 'uploading',
                created_by: input.owner_id,
                metadata: existing.metadata,
              })
              .returning('id')
              .executeTakeFirstOrThrow()
            versionId = replacement.id
            supersededVersionId = existing.version_id
            await executor
              .updateTable('assets')
              .set({
                current_version: versionNumber,
                status: 'uploading',
                updated_at: new Date(),
              })
              .where('id', '=', existing.id)
              .where('tenant_id', '=', input.tenant_id)
              .execute()
          } else if (
            info.error &&
            (!('statusCode' in info.error) || String(info.error.statusCode) !== '404')
          ) {
            throw Object.assign(new Error('Capture upload storage metadata is unavailable'), {
              code: 'UPLOAD_STORAGE_METADATA_UNAVAILABLE',
            })
          }
        }
        const signed = done
          ? null
          : await getSupabaseServiceClient()
              .storage.from(existing.storage_bucket)
              .createSignedUploadUrl(storagePath)
        if (signed?.error) throw new Error('Upload resume is unavailable')
        return {
          asset_id: existing.id,
          asset_version_id: versionId,
          superseded_asset_version_id: supersededVersionId,
          version_number: versionNumber,
          bucket: existing.storage_bucket,
          storage_path: storagePath,
          signed_upload_url: signed?.data?.signedUrl || '',
          signed_upload_token: signed?.data?.token,
          max_size_bytes: ceilingBytes,
          resumable_recommended: input.size > RESUMABLE_THRESHOLD_BYTES,
          reused_upload: true,
          already_uploaded: done,
        }
      }
      if (resumeOnly) return null
      if (!['not_requested', 'failed'].includes(capture.triage_status))
        throw new ConflictError('Capture analysis has frozen its media input')
      if (slot.kind !== 'voice' && input.capture_duration_seconds !== undefined)
        throw new ValidationError(
          'Recorded duration belongs only to a voice slot',
          'capture_duration_seconds'
        )
    }
    await this.ensureBucketExists()

    const filename = normalizeFilename(input.filename)
    const title = input.title?.trim() || titleFromFilename(filename)
    const versionNumber = 1

    const asset = await executor
      .insertInto('assets')
      .values({
        tenant_id: input.tenant_id,
        owner_id: input.owner_id,
        work_capture_id: input.work_capture_id || null,
        work_capture_slot_id: input.work_capture_slot_id || null,
        processing_authorized_at: null,
        title,
        description: input.description || null,
        original_filename: filename,
        mime: input.mime,
        size_bytes: input.size,
        read_only: Boolean(input.read_only),
        no_ai_usage: Boolean(input.no_ai_usage),
        current_version: versionNumber,
        status: 'uploading',
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    const storagePath = this.buildStoragePath(input.tenant_id, asset.id, versionNumber, filename)

    const version = await executor
      .insertInto('asset_versions')
      .values({
        asset_id: asset.id,
        version_number: versionNumber,
        storage_bucket: ASSET_BUCKET,
        storage_path: storagePath,
        filename,
        mime: input.mime,
        size_bytes: input.size,
        status: 'uploading',
        created_by: input.owner_id,
        metadata: input.work_capture_id
          ? {
              capture_media: {
                slot_id: input.work_capture_slot_id,
                duration_seconds: input.capture_duration_seconds ?? null,
                kind: captureKind,
              },
            }
          : undefined,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    await this.replaceEntityLinks(asset.id, input.entity_links || [], executor)

    await this.insertAuditLog(
      {
        tenant_id: input.tenant_id,
        asset_id: asset.id,
        asset_version_id: version.id,
        action: 'upload',
        actor_id: input.owner_id,
        actor_type: 'user',
        metadata: {
          mode: 'direct_upload',
          filename,
        },
      },
      executor
    )

    const supabase = getSupabaseServiceClient()
    const { data, error } = await supabase.storage
      .from(ASSET_BUCKET)
      .createSignedUploadUrl(storagePath)

    if (error || !data?.signedUrl) {
      throw new Error(error?.message || 'Failed to create signed upload URL')
    }

    return {
      asset_id: asset.id,
      asset_version_id: version.id,
      version_number: versionNumber,
      bucket: ASSET_BUCKET,
      storage_path: storagePath,
      signed_upload_url: data.signedUrl,
      signed_upload_token: data.token,
      max_size_bytes: ceilingBytes,
      resumable_recommended: input.size > RESUMABLE_THRESHOLD_BYTES,
    }
  }

  async finalizeUpload(input: FinalizeUploadInput): Promise<any> {
    const version = await this.getAssetVersionForFinalize(
      input.tenant_id,
      input.asset_id,
      input.asset_version_id,
      input.mailbox_access
    )
    if (!version?.asset.work_capture_id) return this.finalizeUploadInScope(input)

    // Observe storage before locking. Resume and finalization serialize on the capture,
    // so a late old-version finalize cannot republish a superseded version as current.
    const observed = input.authoritative_storage || (await this.observeUploadForFinalize(input))
    const finalize = async (executor: Kysely<Database>) => {
      const capture = await executor
        .selectFrom('work_capture')
        .select('id')
        .where('id', '=', version.asset.work_capture_id!)
        .where('tenant_id', '=', input.tenant_id)
        .where('owner_user_id', '=', input.actor_id)
        .where('deleted_at', 'is', null)
        .where('state', '=', 'in_box')
        .forUpdate()
        .executeTakeFirst()
      if (!capture) throw new AssetNotFoundError()
      return new AssetService(executor, this.internalUploadLifecycle).finalizeUploadInScope({
        ...input,
        authoritative_storage: observed,
      })
    }
    return this.db.isTransaction ? finalize(this.db) : this.db.transaction().execute(finalize)
  }

  /** The route validates before quota settlement; finalization rechecks under its capture lock. */
  validateUploadObservation(
    input: Pick<FinalizeUploadInput, 'actual_size' | 'checksum' | 'detected_mime'>,
    observed: ObservedStorageObject
  ): void {
    if (input.actual_size !== observed.size_bytes) {
      throw Object.assign(
        new Error('Client size does not match the storage-observed object size.'),
        {
          code: 'UPLOAD_FINALIZE_SIZE_MISMATCH',
        }
      )
    }
    if (input.checksum && input.checksum.toLowerCase() !== observed.checksum_sha256) {
      throw Object.assign(
        new Error('Client checksum does not match the storage-observed checksum.'),
        {
          code: 'UPLOAD_FINALIZE_CHECKSUM_MISMATCH',
        }
      )
    }
    // A client MIME is a hint. Byte-derived MIME is authoritative, including when the
    // filename or browser content type disagrees with the actual format.
  }

  private async finalizeUploadInScope(input: FinalizeUploadInput): Promise<any> {
    const assetWithVersion = await this.getAssetVersionForFinalize(
      input.tenant_id,
      input.asset_id,
      input.asset_version_id,
      input.mailbox_access
    )
    if (!assetWithVersion) {
      throw new Error('Asset/version not found')
    }

    if (
      assetWithVersion.asset.work_capture_id &&
      assetWithVersion.asset.current_version !== assetWithVersion.version.version_number
    ) {
      throw Object.assign(new Error('Capture upload version has been superseded by a retry.'), {
        code: 'UPLOAD_FINALIZE_VERSION_SUPERSEDED',
      })
    }

    if (assetWithVersion.asset.work_capture_id && assetWithVersion.version.status !== 'uploading')
      return this.getById(input.tenant_id, input.asset_id, { mailbox_access: input.mailbox_access })

    const observed =
      input.authoritative_storage ||
      (await this.inspectStorageObject(
        assetWithVersion.version.storage_bucket,
        assetWithVersion.version.storage_path,
        await this.uploadCeilingBytes(input.tenant_id, assetWithVersion.version.mime, assetWithVersion.version.filename)
      ))
    this.validateUploadObservation(input, observed)
    const finalMime = normalizeMime(
      observed.mime || assetWithVersion.version.mime || assetWithVersion.asset.mime
    )
    this.validateFilePolicy(
      assetWithVersion.version.filename,
      finalMime,
      observed.size_bytes,
      await this.uploadCeilingBytes(input.tenant_id, finalMime, assetWithVersion.version.filename)
    )

    const finalizedVersion = await this.db
      .updateTable('asset_versions')
      .set({
        size_bytes: observed.size_bytes,
        checksum: observed.checksum_sha256,
        mime: finalMime,
        status: 'uploaded',
        updated_at: new Date(),
      })
      .where('id', '=', input.asset_version_id)
      .where(
        'asset_id',
        'in',
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
      )
      .returning('id')
      .executeTakeFirst()
    if (!finalizedVersion) {
      throw new Error('Asset/version not found')
    }

    await this.db
      .updateTable('assets')
      .set({
        mime: finalMime,
        size_bytes: observed.size_bytes,
        current_version: assetWithVersion.version.version_number,
        status: 'uploaded',
        updated_at: new Date(),
      })
      .where(
        'id',
        'in',
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
      )
      .execute()

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: input.asset_id,
      asset_version_id: input.asset_version_id,
      action: 'upload_finalize',
      actor_id: input.actor_id,
      actor_type: 'user',
      metadata: {
        actual_size: observed.size_bytes,
        mime: finalMime,
        checksum: observed.checksum_sha256,
      },
    })

    if (!assetWithVersion.asset.work_capture_id) {
      await this.enqueuePostUploadJobs(
        input.tenant_id,
        input.asset_id,
        input.asset_version_id,
        finalMime,
        assetWithVersion.version.filename
      )

      void preparedObjectRegistrationService
        .registerAssetById(input.tenant_id, input.asset_id)
        .catch((error) => {
          console.error('[AssetService] Failed to register prepared asset after upload', {
            tenantId: input.tenant_id,
            assetId: input.asset_id,
            error,
          })
        })
      this.queueAssetKnowledgeRefresh(input.tenant_id, input.asset_id, 'asset_finalize_upload')
    }

    const asset = await this.getById(input.tenant_id, input.asset_id, {
      mailbox_access: input.mailbox_access,
    })
    const duplicate = await this.duplicateOfUploadedAsset({
      tenant_id: input.tenant_id,
      actor_id: input.actor_id,
      asset_id: input.asset_id,
      name: assetWithVersion.version.filename,
      size_bytes: observed.size_bytes,
      mime: finalMime,
      checksum: observed.checksum_sha256,
      mailbox_access: input.mailbox_access,
    })
    return { ...asset, ...duplicate }
  }

  async observeUploadForFinalize(
    input: {
      tenant_id: string
      asset_id: string
      asset_version_id: string
    } & AssetMailboxScope
  ): Promise<ObservedStorageObject & { storage_bucket: string; storage_path: string }> {
    const row = await this.getAssetVersionForFinalize(
      input.tenant_id,
      input.asset_id,
      input.asset_version_id,
      input.mailbox_access
    )
    if (!row) {
      const error = new Error('Asset/version not found')
      Object.assign(error, { code: 'UPLOAD_ASSET_NOT_FOUND' })
      throw error
    }
    return {
      ...(await this.inspectStorageObject(
        row.version.storage_bucket,
        row.version.storage_path,
        await this.uploadCeilingBytes(input.tenant_id, row.version.mime, row.version.filename)
      )),
      storage_bucket: row.version.storage_bucket,
      storage_path: row.version.storage_path,
    }
  }

  async initIngest(input: InitIngestInput): Promise<{
    asset_id: string
    asset_version_id: string
    version_number: number
    storage_path: string
    version_status: AssetVersionStatus
    constraints: { max_size_bytes: number; denied_mime: string[] }
    dedup_reused: boolean
  }> {
    const filename = normalizeFilename(input.filename)
    const mime = input.mime || 'application/octet-stream'
    const size = typeof input.size === 'number' ? input.size : null

    if (size !== null && size > 0) {
      this.validateFilePolicy(filename, mime, size)
    } else {
      this.validateFilePolicy(filename, mime, 1)
    }

    await this.ensureBucketExists()

    if (input.source) {
      const existing = await this.findBySource(input.tenant_id, input.source)
      if (existing) {
        return {
          asset_id: existing.asset_id,
          asset_version_id: existing.asset_version_id,
          version_number: existing.version_number,
          storage_path: existing.storage_path,
          version_status: existing.version_status,
          constraints: {
            max_size_bytes: DEFAULT_MAX_BYTES,
            denied_mime: Array.from(MIME_DENYLIST),
          },
          dedup_reused: true,
        }
      }
    }

    const title = input.title?.trim() || titleFromFilename(filename)
    const versionNumber = 1

    const asset = await this.db
      .insertInto('assets')
      .values({
        tenant_id: input.tenant_id,
        owner_id: input.owner_id,
        title,
        description: input.description || null,
        original_filename: filename,
        mime,
        size_bytes: size,
        current_version: versionNumber,
        status: 'ingesting',
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    const storagePath = this.buildStoragePath(input.tenant_id, asset.id, versionNumber, filename)

    const version = await this.db
      .insertInto('asset_versions')
      .values({
        asset_id: asset.id,
        version_number: versionNumber,
        storage_bucket: ASSET_BUCKET,
        storage_path: storagePath,
        filename,
        mime,
        size_bytes: size,
        status: 'uploading',
        created_by: input.owner_id,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    await this.replaceEntityLinks(asset.id, input.entity_links || [])

    if (input.source) {
      await this.db
        .insertInto('asset_sources')
        .values({
          asset_id: asset.id,
          source_provider: input.source.source_provider,
          source_account_id: input.source.source_account_id || null,
          source_object_id: input.source.source_object_id,
          source_parent_type: input.source.source_parent_type || null,
          source_parent_id: input.source.source_parent_id || null,
        })
        .onConflict((oc) =>
          oc.columns(['source_provider', 'source_account_id', 'source_object_id']).doNothing()
        )
        .execute()
    }

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: asset.id,
      asset_version_id: version.id,
      action: 'ingest_init',
      actor_id: null,
      actor_type: 'system',
      metadata: {
        mode: 'server_ingest',
        filename,
        source: input.source || null,
      },
    })

    return {
      asset_id: asset.id,
      asset_version_id: version.id,
      version_number: versionNumber,
      storage_path: storagePath,
      version_status: 'uploading',
      constraints: {
        max_size_bytes: DEFAULT_MAX_BYTES,
        denied_mime: Array.from(MIME_DENYLIST),
      },
      dedup_reused: false,
    }
  }

  /**
   * Streams a request body directly to private storage while computing authoritative size and
   * checksum. Database rows are published only after storage accepts the complete bounded stream.
   */
  async createGeneratedAssetFromStream(input: CreateStreamedAssetInput): Promise<{
    asset_id: string
    asset_version_id: string
    version_number: number
    filename: string
    checksum: string
    size_bytes: number
    mime: string
    storage_bucket: string
    storage_path: string
    dedup_reused: false
    duplicate_check_status: DuplicateAssetLookupResult['status']
    duplicate_of: Pick<DuplicateAssetMatch, 'asset_id' | 'name' | 'uploaded_at'> | null
  }> {
    await this.assertChatLinkTargets(input.tenant_id, input.actor_id || input.owner_id, input.entity_links)
    const runProvenance = getRunTestProvenance(input.tenant_id, input.actor_id || input.owner_id)
    const filename = normalizeFilename(input.filename)
    const mime = input.mime || 'application/octet-stream'
    // The route decides the ceiling for this file (audio has its own); the stream enforces it.
    this.validateFilePolicy(
      filename,
      mime,
      Math.max(1, input.declared_size ?? 1),
      Math.max(DEFAULT_MAX_BYTES, input.max_bytes)
    )
    await this.ensureBucketExists()

    const assetId = randomUUID()
    const assetVersionId = randomUUID()
    const versionNumber = 1
    const storagePath = this.buildStoragePath(input.tenant_id, assetId, versionNumber, filename)
    const support = resolveAssetTextExtractionSupport({ mime, filename })
    const inlineSafeText =
      !input.no_ai_usage &&
      !input.work_capture_derived &&
      support.supported &&
      support.format !== null &&
      isSafeTextFormat(support.format)
    const meter = createBoundedUploadStream(
      input.max_bytes,
      inlineSafeText ? INLINE_SAFE_TEXT_UPLOAD_MAX_BYTES : 0
    )
    const uploadStream = input.stream.pipe(meter.stream)
    let objectCreated = false
    try {
      const upload = await getSupabaseServiceClient()
        .storage.from(ASSET_BUCKET)
        .upload(storagePath, uploadStream, {
          contentType: mime,
          upsert: false,
          duplex: 'half',
          metadata: { lifecycle: 'set-m14', tenant_id: input.tenant_id },
        })
      if (upload.error) {
        // The storage client reports a stream the byte limit ended as its own "fetch failed".
        if (meter.observation().size_bytes > input.max_bytes)
          throw new StreamedAssetLimitError(input.max_bytes)
        throw new Error(upload.error.message || 'Failed to stream asset to storage')
      }
      objectCreated = true
      const observation = meter.observation()
      if (observation.size_bytes <= 0) throw new Error('Uploaded file is empty')
      if (input.declared_size && input.declared_size !== observation.size_bytes) {
        const error = new Error('Declared upload size does not match the observed stream size.')
        Object.assign(error, {
          code: 'UPLOAD_DECLARED_SIZE_MISMATCH',
          declaredSize: input.declared_size,
          observedSize: observation.size_bytes,
        })
        throw error
      }
      const digest = observation.checksum_sha256
      const observed = await this.inspectStorageObject(ASSET_BUCKET, storagePath, input.max_bytes)
      if (observed.size_bytes !== observation.size_bytes || observed.checksum_sha256 !== digest) {
        const error = new Error('Stored object facts do not match the streamed upload.')
        Object.assign(error, { code: 'UPLOAD_STORAGE_OBSERVATION_MISMATCH' })
        throw error
      }
      this.validateFilePolicy(
        filename,
        observed.mime,
        observed.size_bytes,
        Math.min(input.max_bytes, await this.uploadCeilingBytes(input.tenant_id, observed.mime, filename))
      )
      const title = input.title?.trim() || titleFromFilename(filename)
      const actorId = input.actor_id || input.owner_id
      const actorType = input.actor_type ?? 'system'
      const now = new Date()
      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('assets')
          .values({
            id: assetId,
            tenant_id: input.tenant_id,
            owner_id: input.owner_id,
            title,
            description: input.description || null,
            // The name the person gave the file; only the storage path needs the ASCII form.
            original_filename: displayFilename(input.filename, filename),
            mime: observed.mime || mime,
            size_bytes: observation.size_bytes,
            read_only: Boolean(input.read_only),
            no_ai_usage: Boolean(input.no_ai_usage),
            current_version: versionNumber,
            status: 'ready',
            created_at: now,
            updated_at: now,
          })
          .execute()
        await trx
          .insertInto('asset_versions')
          .values({
            id: assetVersionId,
            asset_id: assetId,
            version_number: versionNumber,
            storage_bucket: ASSET_BUCKET,
            storage_path: storagePath,
            filename,
            mime: observed.mime || mime,
            size_bytes: observation.size_bytes,
            checksum: digest,
            metadata: {
              source: input.audit_source,
              lifecycle: 'set-m14',
              ...(runProvenance ? { run_provenance: runProvenance } : {}),
            },
            status: 'ready',
            created_by: actorId,
            created_at: now,
            updated_at: now,
          })
          .execute()
      })

      await this.addEntityLinks(assetId, input.entity_links || [])
      await this.insertAuditLog({
        tenant_id: input.tenant_id,
        asset_id: assetId,
        asset_version_id: assetVersionId,
        action: 'upload',
        actor_id: actorId,
        actor_type: actorType,
        metadata: {
          mode: 'streamed_asset',
          source: input.audit_source,
          ...(runProvenance ? { run_provenance: runProvenance } : {}),
          filename,
          checksum: digest,
          size_bytes: observation.size_bytes,
        },
      })
      // The streamed browser path reuses the same canonical inline producer as buffered uploads.
      // Storage size/checksum verification above must finish before derived text is published.
      const inlineBytes = meter.takeCapturedBytes()
      const storedSupport = resolveAssetTextExtractionSupport({
        mime: observed.mime || mime,
        filename,
      })
      const inlineTextPrepared =
        inlineBytes !== null &&
        storedSupport.supported &&
        storedSupport.format !== null &&
        isSafeTextFormat(storedSupport.format) &&
        (await this.tryPrepareChatUploadInline({
          userId: actorId,
          tenantId: input.tenant_id,
          assetId,
          assetVersionId,
          bytes: inlineBytes,
          mime: observed.mime || mime,
          filename,
        }).catch(() => false))
      await this.enqueuePostUploadJobs(
        input.tenant_id,
        assetId,
        assetVersionId,
        observed.mime || mime,
        filename,
        { skipTextExtract: inlineTextPrepared, chatUpload: input.audit_source === 'chat_upload' }
      )
      void preparedObjectRegistrationService
        .registerAssetById(input.tenant_id, assetId)
        .catch(() => undefined)
      this.queueAssetKnowledgeRefresh(input.tenant_id, assetId, 'asset_stream_upload')
      const duplicate = await this.duplicateOfUploadedAsset({
        tenant_id: input.tenant_id,
        actor_id: input.owner_id,
        asset_id: assetId,
        name: displayFilename(input.filename, filename),
        size_bytes: observation.size_bytes,
        mime: observed.mime || mime,
        checksum: digest,
        mailbox_access: input.mailbox_access,
      })
      return {
        asset_id: assetId,
        asset_version_id: assetVersionId,
        version_number: versionNumber,
        filename,
        checksum: digest,
        size_bytes: observation.size_bytes,
        mime: observed.mime,
        storage_bucket: ASSET_BUCKET,
        storage_path: storagePath,
        dedup_reused: false,
        ...duplicate,
      }
    } catch (error) {
      meter.discardCapturedBytes()
      input.stream.destroy(error instanceof Error ? error : undefined)
      if (objectCreated) {
        await getSupabaseServiceClient()
          .storage.from(ASSET_BUCKET)
          .remove([storagePath])
          .catch(() => undefined)
      }
      // Also when the storage client throws instead of answering: past the limit is the limit.
      if (
        !(error instanceof StreamedAssetLimitError) &&
        meter.observation().size_bytes > input.max_bytes
      )
        throw new StreamedAssetLimitError(input.max_bytes)
      throw error
    }
  }

  /** Reads authoritative size, digest and content type from the complete stored upload. */
  async inspectStorageObject(
    bucket: string,
    storagePath: string,
    maxBytes = DEFAULT_MAX_BYTES
  ): Promise<ObservedStorageObject> {
    const storage = getSupabaseServiceClient().storage.from(bucket)
    const info = await storage.info(storagePath)
    if (info.error || !info.data) {
      const error = new Error(info.error?.message || 'Storage object not found')
      Object.assign(error, { code: 'UPLOAD_STORAGE_OBJECT_NOT_FOUND' })
      throw error
    }
    const metadataSize = Number(info.data.size ?? info.data.metadata?.size ?? 0)
    if (metadataSize > maxBytes) throw new StreamedAssetLimitError(maxBytes)
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY
    const baseUrl = env.SUPABASE_URL
    if (!serviceKey || !baseUrl) throw new Error('Supabase storage inspection is not configured')
    const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/')
    const objectUrl = `${baseUrl.replace(/\/$/, '')}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodedPath}`
    const response = await fetch(
      objectUrl,
      {
        headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
      }
    )
    if (!response.ok || !response.body) {
      const error = new Error(`Storage object inspection failed with HTTP ${response.status}.`)
      Object.assign(error, { code: 'UPLOAD_STORAGE_OBJECT_READ_FAILED' })
      throw error
    }
    const checksum = createHash('sha256')
    const prefix = Buffer.alloc(64 * 1024)
    let prefixSize = 0
    const textDecoder = new TextDecoder('utf-8', { fatal: true })
    let validText = true
    let size = 0
    const mimeHint = info.data.contentType || String(info.data.metadata?.mimetype || info.data.metadata?.contentType || '')
    const nonUtf8 = nonUtf8CheckFor(mimeHint, storagePath.slice(storagePath.lastIndexOf('/') + 1))
    for await (const chunk of response.body as any) {
      const bytes = Buffer.from(chunk)
      size += bytes.byteLength
      if (size > maxBytes) throw new StreamedAssetLimitError(maxBytes)
      checksum.update(bytes)
      nonUtf8?.update(bytes)
      const retained = Math.min(bytes.length, prefix.length - prefixSize)
      if (retained > 0) { bytes.copy(prefix, prefixSize, 0, retained); prefixSize += retained }
      if (validText) {
        if (bytes.some((value) => value < 0x20 && ![9, 10, 12, 13].includes(value))) validText = false
        else {
          try { textDecoder.decode(bytes, { stream: true }) } catch { validText = false }
        }
      }
    }
    if (metadataSize > 0 && metadataSize !== size) {
      const error = new Error('Storage metadata size does not match the object stream.')
      Object.assign(error, { code: 'UPLOAD_STORAGE_SIZE_MISMATCH' })
      throw error
    }
    if (validText) {
      try { textDecoder.decode() } catch { validText = false }
    }
    const head = prefix.subarray(0, prefixSize)
    let mime = await detectAssetContentPrefix(head, mimeHint, size <= prefix.length)
    if (mime === 'application/zip' && size <= MAX_DOCUMENT_EXTRACTION_INPUT_BYTES) {
      let tail = head
      const tailStart = Math.max(0, size - prefix.length)
      if (size > prefix.length) {
        // The same authenticated object endpoint supports conditional HTTP range reads.
        // Never consume a full-body response when a storage proxy ignores Range.
        const etag = response.headers.get('etag')
        if (etag) {
          const ranged = await fetch(objectUrl, { headers: {
            apikey: serviceKey, authorization: `Bearer ${serviceKey}`,
            range: `bytes=${tailStart}-${size - 1}`, 'if-match': etag,
          } })
          const expectedRange = `bytes ${tailStart}-${size - 1}/${size}`
          if (ranged.status === 206 && ranged.body &&
              ranged.headers.get('content-range') === expectedRange && ranged.headers.get('etag') === etag) {
            tail = Buffer.alloc(size - tailStart)
            let received = 0
            for await (const chunk of ranged.body as any) {
              const bytes = Buffer.from(chunk)
              if (received + bytes.length > tail.length) { received = -1; break }
              bytes.copy(tail, received)
              received += bytes.length
            }
            if (received !== tail.length) tail = Buffer.alloc(0)
          } else {
            await ranged.body?.cancel()
            tail = Buffer.alloc(0)
          }
        } else tail = Buffer.alloc(0)
      }
      mime = officeMimeFromZipTail(tail, tailStart, size)
    }
    mime = uploadedTextMime(mime, nonUtf8?.finish(), mimeHint)
    if (!mime && validText && size > 0) {
      const hintedMime = normalizeMime(mimeHint)
      mime = hintedMime.startsWith('text/') ? hintedMime : 'text/plain'
    }
    return {
      size_bytes: size,
      checksum_sha256: checksum.digest('hex'),
      mime: mime || 'application/octet-stream',
      etag: info.data.etag || null,
    }
  }

  /** Best-effort compensation for a newly streamed object that failed before lifecycle settlement. */
  async compensateStreamedAsset(input: {
    tenant_id: string
    asset_id: string
    asset_version_id: string
    storage_bucket: string
    storage_path: string
  }): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async (trx) => {
      const owned = await trx
        .selectFrom('asset_versions as version')
        .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
        .select('version.id')
        .where('asset.tenant_id', '=', input.tenant_id)
        .where('asset.id', '=', input.asset_id)
        .where('version.id', '=', input.asset_version_id)
        .where('version.storage_bucket', '=', input.storage_bucket)
        .where('version.storage_path', '=', input.storage_path)
        .forUpdate()
        .executeTakeFirst()
      if (!owned) return
      await trx
        .updateTable('asset_versions')
        .set({ status: 'deleted', deleted_at: now, updated_at: now })
        .where('id', '=', input.asset_version_id)
        .execute()
      await trx
        .updateTable('assets')
        .set({ status: 'deleted', deleted_at: now, updated_at: now })
        .where('id', '=', input.asset_id)
        .execute()
    })
    await getSupabaseServiceClient()
      .storage.from(input.storage_bucket)
      .remove([input.storage_path])
      .catch(() => undefined)
  }

  async createGeneratedAssetFromBuffer(
    input: CreateGeneratedAssetInput
  ): Promise<CreateGeneratedAssetResult> {
    return this.createGeneratedAssetFromBufferInternal(input, false)
  }

  /** Persist validated renderer bytes as a ready asset, without scheduling upload-derived work. */
  async createGeneratedArtifactOutputFromBuffer(
    input: CreateGeneratedArtifactOutputInput
  ): Promise<CreateGeneratedAssetResult> {
    return this.createGeneratedAssetFromBufferInternal(
      { ...input, audit_source: ARTIFACT_RENDER_OUTPUT_AUDIT_SOURCE },
      true
    )
  }

  /** Authored render text uses the same consent-aware writer and segments as extracted files. */
  async persistGeneratedArtifactText(input: {
    tenantId: string; ownerUserId: string; assetVersionId: string
    artifactType: ArtifactType; sourceManifest: unknown; title: string
  }): Promise<boolean> {
    const version = await this.db.selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select(['version.id', 'asset.no_ai_usage'])
      .where('asset.tenant_id', '=', input.tenantId).where('asset.owner_id', '=', input.ownerUserId)
      .where('version.id', '=', input.assetVersionId).where('version.deleted_at', 'is', null)
      .where('asset.deleted_at', 'is', null)
      .where(sql<boolean>`version.metadata->>'source' = 'artifact_render_worker'`)
      .executeTakeFirst()
    if (!version || version.no_ai_usage) return false
    const result = extractArtifactSourceText(input.artifactType, input.sourceManifest, input.title)
    if (!result?.text.trim()) return false
    return this.persistArtifactTextIfMissing({ ...input, userId: input.ownerUserId }, result)
  }

  private async persistArtifactTextIfMissing(
    input: { tenantId: string; userId: string; assetVersionId: string },
    result: AssetTextExtractionResult,
    assertCanPersist?: (trx: Transaction<Database>) => Promise<void>
  ): Promise<boolean> {
    const persist = async (trx: Transaction<Database>) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-text-write:${input.assetVersionId}`}, 0))`.execute(trx)
      const owned = await trx.selectFrom('asset_versions as version')
        .innerJoin('assets as asset', 'asset.id', 'version.asset_id').select('version.id')
        .where('asset.tenant_id', '=', input.tenantId).where('asset.owner_id', '=', input.userId)
        .where('asset.no_ai_usage', '=', false).where('asset.deleted_at', 'is', null)
        .where('version.id', '=', input.assetVersionId).where('version.deleted_at', 'is', null)
        .forShare('asset').executeTakeFirst()
      if (!owned) throw new AssetPreparationBlockedError('NO_AI_USAGE', 'Die Datei darf derzeit nicht gelesen werden.')
      if (assertCanPersist) await assertCanPersist(trx)
      if ((await this.loadCanonicalAssetText(input.assetVersionId, trx))?.textPlain.trim()) return true
      await this.promoteAssetText(input.assetVersionId, result, trx)
      return true
    }
    return this.db.isTransaction
      ? persist(this.db as Transaction<Database>) : this.db.transaction().execute(persist)
  }

  /** One owner-authorized read repair, only for the requested exact artifact output. No bulk
   * backfill and no background worker: stored text -> authored text or uploaded bytes -> PDF text -> local page OCR. */
  async ensureDocumentTextForRead(input: {
    tenantId: string; userId: string; assetId: string; assetVersionId: string; signal?: AbortSignal
  }): Promise<{ available: boolean; reason?: string; reasonCode?: 'ASSET_TEXT_UNAVAILABLE' | 'PERMISSION_DENIED' }> {
    input.signal?.throwIfAborted()
    const authorized = await this.db.selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select(['version.id', 'version.metadata', 'asset.no_ai_usage'])
      .where('asset.tenant_id', '=', input.tenantId).where('asset.owner_id', '=', input.userId)
      .where('asset.id', '=', input.assetId).where('version.id', '=', input.assetVersionId)
      .where('asset.deleted_at', 'is', null).where('version.deleted_at', 'is', null)
      .where(artifactRenderBackingExclusionPredicate('asset.id', input.userId))
      .executeTakeFirst()
    if (!authorized || authorized.no_ai_usage) return { available: false, reasonCode: 'PERMISSION_DENIED', reason: 'Asset text access is no longer authorized.' }
    const stored = await this.loadCanonicalAssetText(input.assetVersionId)
    if (stored?.textPlain.trim()) return { available: true }
    const sources = await sql<{ revision_id: string; artifact_type: ArtifactType; title: string; source_manifest: unknown }>`
      SELECT revision.id AS revision_id, instance.artifact_type, instance.title, revision.source_manifest
      FROM public.artifact_output output
      JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
      JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
      WHERE output.asset_version_id = ${input.assetVersionId}::uuid AND output.tenant_id = ${input.tenantId}::uuid
        AND output.role = 'primary' AND output.state = 'ready'
        AND instance.owner_user_id = ${input.userId}::uuid AND instance.deleted_at IS NULL
    `.execute(this.db)
    const source = sources.rows[0]
    if (!source) {
      // The upload reader excludes render outputs. Missing output provenance is not a denial.
      const metadata = authorized.metadata as { source?: unknown } | null
      if (metadata?.source === 'artifact_render_worker') return {
        available: false, reasonCode: 'ASSET_TEXT_UNAVAILABLE',
        reason: 'no readable text for this file (generated document / render output) - content not searchable',
      }
      return this.ensureUploadedDocumentTextForRead(input)
    }
    const checkAccess = async () => {
      input.signal?.throwIfAborted()
      const live = await this.db.selectFrom('assets').select('id')
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.assetId)
        .where('owner_id', '=', input.userId).where('no_ai_usage', '=', false)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!live) throw new AssetPreparationBlockedError('NO_AI_USAGE', 'Die Datei darf nicht mehr gelesen werden.')
      await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: input.assetVersionId })
    }
    try {
      await checkAccess()
      if (await this.persistGeneratedArtifactText({ tenantId: input.tenantId, ownerUserId: input.userId,
        assetVersionId: input.assetVersionId, artifactType: source.artifact_type,
        sourceManifest: source.source_manifest, title: source.title })) return { available: true }
      type Backing = { id: string; asset_id: string; mime: string; filename: string; storage_bucket: string; storage_path: string; role: string }
      const backing = await sql<Backing>`
        SELECT version.id, version.asset_id, version.mime, version.filename, version.storage_bucket, version.storage_path, output.role
        FROM public.artifact_output output JOIN public.asset_versions version ON version.id = output.asset_version_id
        JOIN public.assets asset ON asset.id = version.asset_id
        WHERE output.tenant_id = ${input.tenantId}::uuid AND output.revision_id = ${source.revision_id}::uuid
          AND output.state = 'ready' AND asset.tenant_id = ${input.tenantId}::uuid
          AND asset.owner_id = ${input.userId}::uuid AND asset.no_ai_usage = false
          AND asset.deleted_at IS NULL AND version.deleted_at IS NULL
          AND ((output.role = 'primary' AND output.format = 'pdf') OR output.role LIKE 'slide-page-%')
        ORDER BY CASE WHEN output.role = 'primary' THEN 0 ELSE 1 END, output.role
      `.execute(this.db)
      const download = async (row: Backing) => {
        await checkAccess()
        await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: row.id })
        const bytes = await getSupabaseServiceClient().storage.from(row.storage_bucket).download(row.storage_path)
        if (bytes.error || !bytes.data) throw new Error('ARTIFACT_BYTES_UNAVAILABLE')
        return Buffer.from(await bytes.data.arrayBuffer())
      }
      const pdf = backing.rows.find(row => row.role === 'primary')
      if (pdf) {
        try {
        const pdfText = await this.loadCanonicalAssetText(pdf.id)
        const result = pdfText?.textPlain.trim()
          ? { text: pdfText.textPlain, normalizedText: normalizeExtractedText(pdfText.textPlain, Infinity),
              source: pdfText.textSource, confidence: pdfText.confidence,
              status: 'completed', qualityState: 'usable', charCount: pdfText.textPlain.length,
              normalizedCharCount: normalizeExtractedText(pdfText.textPlain, Infinity).length,
              pageCount: null, warnings: [], errors: [],
              metadata: { coverage_status: pdfText.coverageStatus ?? 'partial', provenance: 'artifact_revision_pdf' } } satisfies AssetTextExtractionResult
          : await extractTextFromBytes({ bytes: await download(pdf), mime: pdf.mime,
              filename: pdf.filename, jobType: 'text_extract' })
        if (result.text.trim()) {
          await checkAccess()
          await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: pdf.id })
          await this.persistArtifactTextIfMissing(input, { ...result,
            metadata: { ...result.metadata, artifact_read_source_version: pdf.id } })
          return { available: true }
        }
        } catch (error) {
          input.signal?.throwIfAborted()
          if (error instanceof AssetPreparationBlockedError) throw error
          // A PDF failure does not hide readable slide images of this same revision.
        }
      }
      const pages = backing.rows.filter(row => row.role !== 'primary')
      const manifest = source.source_manifest as { spec?: { slides?: unknown[] }; slides?: unknown[] } | null
      const declaredSlides = manifest?.spec?.slides ?? manifest?.slides
      const expectedPages = Array.isArray(declaredSlides) ? declaredSlides.length : null
      const pageNumbers = new Set(pages.map(page => Number(page.role.slice('slide-page-'.length))))
      const missingPages = expectedPages === null ? [] : Array.from({ length: expectedPages }, (_, index) => index + 1)
        .filter(number => !pageNumbers.has(number))
      const segments: NonNullable<AssetTextExtractionResult['segments']> = []
      let text = ''
      let complete = expectedPages !== null && expectedPages > 0 && missingPages.length === 0 && pages.length === expectedPages
      let readablePages = 0
      for (const page of pages) {
        let pageText = ''
        try {
        const result = await extractTextFromBytes({ bytes: await download(page), mime: page.mime,
          filename: page.filename, jobType: 'ocr',
          readImagePage: documentImageReader({ tenantId: input.tenantId, userId: input.userId,
            assetVersionId: page.id, checkAccess: async () => {
              await checkAccess()
              await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: page.id })
            } }),
        })
        pageText = result.text.trim()
        if (!['complete', 'complete_for_request'].includes(String(result.metadata.coverage_status))) complete = false
        } catch (error) {
          input.signal?.throwIfAborted()
          if (error instanceof AssetPreparationBlockedError) throw error
        }
        if (pageText) readablePages++
        else complete = false
        const number = Number(page.role.slice('slide-page-'.length))
        const value = `Folie ${number}:\n${pageText || 'Der Inhalt dieser Folie konnte nicht ausgelesen werden.'}`
        if (text) text += '\n\n'
        const start = text.length
        text += value
        segments.push({ text: value, charStart: start, charEnd: text.length, kind: 'slide', pageNumber: number })
      }
      if (readablePages > 0) {
        await checkAccess()
        for (const page of pages) await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: page.id })
        const warnings = [
          ...(missingPages.length ? [`Die Folien ${missingPages.join(', ')} fehlen und konnten nicht gelesen werden.`] : []),
          ...(expectedPages === null ? ['Die Gesamtzahl der Dokumentseiten ist nicht belegt; weitere Seiten können fehlen.'] : []),
          ...(readablePages < pages.length ? [`${pages.length - readablePages} vorhandene Folien konnten nicht ausgelesen werden.`] : []),
        ]
        await this.persistArtifactTextIfMissing(input, { text, normalizedText: normalizeExtractedText(text, Infinity),
          source: 'ocr', status: 'completed', qualityState: 'usable', charCount: text.length,
          normalizedCharCount: normalizeExtractedText(text, Infinity).length, pageCount: expectedPages ?? pages.length, confidence: null, warnings, errors: [],
          metadata: { provenance: 'artifact_revision_slides', coverage_status: complete ? 'complete_for_request' : 'partial',
            output_truncated: false, missing_pages: missingPages, warnings }, segments })
        return { available: true }
      }
      return { available: false, reason: 'Für diese Datei ist weder Quelltext noch lesbarer PDF- oder Folientext vorhanden.' }
    } catch (error) {
      input.signal?.throwIfAborted()
      if (error instanceof AssetPreparationBlockedError) return error.code === 'NO_AI_USAGE'
        ? { available: false, reasonCode: 'PERMISSION_DENIED', reason: 'Asset text access is no longer authorized.' }
        : { available: false, reasonCode: 'ASSET_TEXT_UNAVAILABLE', reason: 'The source version is unavailable; no readable text for this file - content not searchable.' }
      return { available: false, reason: 'Der Dateiinhalt konnte gerade nicht aus PDF oder Folien ausgelesen werden.' }
    }
  }

  /** Uploads use the same extractor as normal preparation jobs, bound to their original
   * current version. Conversion is local; no derived asset, queue or provider request is made. */
  private async ensureUploadedDocumentTextForRead(input: {
    tenantId: string; userId: string; assetId: string; assetVersionId: string; signal?: AbortSignal
  }): Promise<{ available: boolean; reason?: string; reasonCode?: 'ASSET_TEXT_UNAVAILABLE' | 'PERMISSION_DENIED' }> {
    const checkAccess = async (executor: Kysely<Database> | Transaction<Database> = this.db) => {
      input.signal?.throwIfAborted()
      await this.assertChatFileAccess({ asset_id: input.assetId, tenant_id: input.tenantId,
        user_id: input.userId, actor_tenant_id: input.tenantId })
      const mailboxAccess = await this.mailboxAccessForUser(input.tenantId, input.userId)
      const row = await executor.selectFrom('assets')
        .innerJoin('asset_versions as version', 'version.asset_id', 'assets.id')
        .select(['version.id', 'version.filename', 'version.mime', 'version.storage_bucket', 'version.storage_path'])
        .where('assets.tenant_id', '=', input.tenantId).where('assets.owner_id', '=', input.userId)
        .where('assets.id', '=', input.assetId).where('assets.no_ai_usage', '=', false)
        .where('assets.deleted_at', 'is', null).where('assets.status', '!=', 'deleted')
        .where('version.id', '=', input.assetVersionId).where('version.deleted_at', 'is', null)
        .whereRef('assets.current_version', '=', 'version.version_number')
        .where(sql<boolean>`COALESCE(version.metadata->>'source', '') <> 'artifact_render_worker'`)
        .$call(this.scopeAssetLookup('assets', mailboxAccess))
        .$if(executor.isTransaction, qb => qb.forShare('assets'))
        .executeTakeFirst()
      if (!row) throw new AssetPreparationBlockedError('SOURCE_DELETED', 'Die aktuelle Dateifassung ist nicht zum Lesen freigegeben.')
      await this.assertAssetPreparationAllowed({ tenantId: input.tenantId, assetVersionId: input.assetVersionId }, executor)
      return row
    }
    try {
      const version = await checkAccess()
      const support = resolveAssetTextExtractionSupport({ mime: version.mime, filename: version.filename })
      if (!support.supported || !support.nativeExtraction) {
        return { available: false, reason: 'The app cannot take text from this kind of file when it is opened.' }
      }
      const existing = await this.loadCanonicalAssetText(input.assetVersionId)
      if (existing?.textPlain.trim()) return { available: true }
      const taken = await readingOfSameContent(this.db, { ...input, kind: 'text_extract' }, input.signal) ??
        (support.ocrSupported ? await readingOfSameContent(this.db, { ...input, kind: 'ocr' }, input.signal) : null)
      // Meanwhile the job of this very file can have finished. Its text is never overwritten here.
      if (taken || (await this.loadCanonicalAssetText(input.assetVersionId))?.textPlain.trim()) {
        if (taken) await this.persistArtifactTextIfMissing(input, taken, async trx => { await checkAccess(trx) })
        return { available: true }
      }
      let download = await getSupabaseServiceClient().storage.from(version.storage_bucket).download(version.storage_path)
      if (download.error || !download.data) {
        const repair = await this.repairMissingMailAttachmentForRead(input, checkAccess)
        if (!repair.available) return repair
        await checkAccess()
        download = await getSupabaseServiceClient().storage.from(version.storage_bucket).download(version.storage_path)
        if (download.error || !download.data) return { available: false, reason: 'The stored attachment bytes could not be read after download.' }
      }
      await checkAccess()
      const bytes = Buffer.from(await download.data.arrayBuffer())
      const result = await extractTextFromBytes({ bytes, mime: version.mime, filename: version.filename,
        jobType: 'text_extract', signal: input.signal, localOcrFallback: true,
        presentationServiceUrl: support.format === 'pdf' ? undefined : await audioPresentationSettingsService.getGotenbergUrl(input.tenantId) })
      await checkAccess()
      const known = unreadableReason(result.errors)
      if (!result.text.trim()) return { available: false, reason: known ? UNREADABLE[known]
        : result.metadata.failure_code === 'PRESENTATION_CONVERTER_FAILED' ? 'Der lokale PDF-Konverter konnte diese Präsentation nicht öffnen.'
        : 'Der PDF-/OCR-Lesepfad konnte keinen lesbaren Text aus dieser Datei gewinnen.' }
      await this.persistArtifactTextIfMissing(input, { ...result,
        metadata: { ...result.metadata, upload_read_source_version: input.assetVersionId } },
        async trx => { await checkAccess(trx) })
      return { available: true }
    } catch (error) {
      input.signal?.throwIfAborted()
      if (error instanceof AssetPreparationBlockedError) return error.code === 'NO_AI_USAGE'
        ? { available: false, reasonCode: 'PERMISSION_DENIED', reason: 'Asset text access is no longer authorized.' }
        : { available: false, reasonCode: 'ASSET_TEXT_UNAVAILABLE', reason: 'The source version is unavailable; no readable text for this file - content not searchable.' }
      return { available: false, reason: 'Der Dateiinhalt konnte nicht aus Originaltext, PDF oder lokaler OCR gelesen werden.' }
    }
  }

  /** Repair only this authorized attachment/version in its existing object; never create a second asset. */
  private async repairMissingMailAttachmentForRead(
    input: { tenantId: string; userId: string; assetId: string; assetVersionId: string; signal?: AbortSignal },
    checkAccess: () => Promise<{ filename: string; mime: string | null; storage_bucket: string; storage_path: string }>
  ): Promise<{ available: boolean; reason?: string }> {
    return this.db.connection().execute(async connection => {
      const key = `asset-attachment-read:${input.assetVersionId}`
      await sql`select pg_advisory_lock(hashtextextended(${key}, 0))`.execute(connection)
      try {
        const version = await checkAccess()
        const storage = getSupabaseServiceClient().storage.from(version.storage_bucket)
        const cached = await storage.download(version.storage_path)
        if (cached.data && !cached.error) return { available: true }
        // A failed cache read is not an authorization decision. Storage can return an
        // untyped HTTP 400 for a missing object; re-authorize the exact provider source below.
        const findSource = () => this.db.selectFrom('email_attachment as ea')
          .innerJoin('email_attachment_source as eas', join => join
            .on('eas.email_attachment_id', '=', sql<string>`COALESCE(ea.superseded_by_attachment_id, ea.id)`).onRef('eas.tenant_id', '=', 'ea.tenant_id')
            .onRef('eas.user_id', '=', 'ea.user_id').onRef('eas.source_account_id', '=', 'ea.source_account_id')
            .onRef('eas.source_provider', '=', 'ea.source_provider'))
          .innerJoin('email_message as em', join => join
            .onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
            .onRef('em.user_id', '=', 'ea.user_id').onRef('em.source_account_id', '=', 'eas.source_account_id')
            .onRef('em.source_provider', '=', 'eas.source_provider')
            .onRef('em.provider_message_id', '=', 'eas.provider_message_id'))
          .innerJoin('integration_account as ia', join => join
            .onRef('ia.id', '=', 'eas.source_account_id').onRef('ia.tenant_id', '=', 'eas.tenant_id')
            .onRef('ia.user_id', '=', 'eas.user_id').on(sql<boolean>`ia.provider = eas.source_provider::text`))
          .select(['ea.id as email_attachment_id', 'ea.mime_type', 'ea.dam_error', 'eas.source_provider', 'eas.source_account_id',
            'eas.provider_message_id', 'eas.provider_attachment_id', 'em.received_at', 'em.sent_at'])
          .where('ea.tenant_id', '=', input.tenantId).where('ea.user_id', '=', input.userId)
          .where('ea.asset_id', '=', input.assetId).where('ea.asset_version_id', '=', input.assetVersionId)
          .where('ea.deleted_at', 'is', null).where('ea.is_inline', '=', false)
          .where('em.deleted_at', 'is', null).where('ia.status', '=', 'active')
          .where('eas.source_provider', 'in', ['google', 'microsoft']).executeTakeFirst()
        const source = await findSource()
        if (!source) return { available: false, reason: 'The attachment source is unavailable or access has been revoked.' }
        if ((source.dam_error as { code?: string } | null)?.code === 'ATTACHMENT_DELETED_AT_PROVIDER') {
          return { available: false, reason: 'ATTACHMENT_DELETED_AT_PROVIDER: The attachment was deleted at the provider.' }
        }
        try {
          input.signal?.throwIfAborted()
          const fetched = await this.fetchAttachmentBytes(input.tenantId, {
            email_attachment_id: source.email_attachment_id, source_provider: source.source_provider as 'google' | 'microsoft',
            source_account_id: source.source_account_id, provider_message_id: source.provider_message_id,
            provider_attachment_id: source.provider_attachment_id,
          }, source.mime_type || version.mime)
          await checkAccess()
          const currentSource = await findSource()
          if (!currentSource || currentSource.email_attachment_id !== source.email_attachment_id ||
              currentSource.source_account_id !== source.source_account_id ||
              currentSource.provider_attachment_id !== source.provider_attachment_id ||
              currentSource.provider_message_id !== source.provider_message_id) {
            return { available: false, reason: 'Access to this attachment changed during download.' }
          }
          const mime = await detectAssetContentMime(fetched.bytes, fetched.mime || source.mime_type || version.mime, version.filename)
            || 'application/octet-stream'
          this.validateFilePolicy(version.filename, mime, fetched.bytes.byteLength)
          await this.ensureBucketExists()
          const uploaded = await storage.upload(version.storage_path, fetched.bytes, { contentType: mime, upsert: false })
          if (uploaded.error) {
            // A concurrent canonical ingest owns that object's metadata; never finalize it with our losing bytes.
            if (/already exists|duplicate/i.test(uploaded.error.message || '')) return { available: true }
            throw new Error('ATTACHMENT_STORAGE_WRITE_FAILED')
          }
          await checkAccess()
          const skipBackgroundPreparation = !isAfterBackgroundProcessingCutoff(
            source.received_at ?? source.sent_at, env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)
          await this.finalizeIngest({ tenant_id: input.tenantId, asset_id: input.assetId,
            asset_version_id: input.assetVersionId, actual_size: fetched.bytes.byteLength, detected_mime: mime,
            checksum: createHash('sha256').update(fetched.bytes).digest('hex') },
          { skipBackgroundPreparation })
          await this.db.updateTable('email_attachment').set({ dam_ingest_status: 'ready', dam_error: null, updated_at: new Date() })
            .where('id', '=', source.email_attachment_id).where('tenant_id', '=', input.tenantId)
            .where('user_id', '=', input.userId).where('asset_id', '=', input.assetId)
            .where('asset_version_id', '=', input.assetVersionId).where('deleted_at', 'is', null).execute()
          return { available: true }
        } catch (error: any) {
          input.signal?.throwIfAborted()
          const status = Number(error?.response?.status ?? error?.statusCode ?? error?.status ?? error?.code)
          const deleted = status === 404 || status === 410 || error?.code === 'MICROSOFT_ATTACHMENT_RAW_UNAVAILABLE'
          const denied = status === 401 || status === 403 || error instanceof AssetPreparationBlockedError
          const code = deleted ? 'ATTACHMENT_DELETED_AT_PROVIDER' : denied ? 'ATTACHMENT_ACCESS_DENIED' : 'ATTACHMENT_FETCH_FAILED'
          const reason = deleted ? 'The attachment was deleted at the provider.'
            : denied ? 'Access to this attachment was denied.' : 'The attachment could not be downloaded or stored.'
          await this.db.updateTable('email_attachment').set({ dam_ingest_status: 'failed',
            dam_error: { code, message: reason }, updated_at: new Date() })
            .where('id', '=', source.email_attachment_id).where('tenant_id', '=', input.tenantId)
            .where('user_id', '=', input.userId).where('asset_id', '=', input.assetId)
            .where('asset_version_id', '=', input.assetVersionId).where('deleted_at', 'is', null).execute()
          return { available: false, reason: `${code}: ${reason}` }
        }
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection)
      }
    })
  }

  private async createGeneratedAssetFromBufferInternal(
    input: CreateGeneratedAssetInput,
    skipPostUploadJobs: boolean,
    /** No prepared-object registration and no knowledge refresh: nothing reacts to this asset. */
    skipIndexing = false
  ): Promise<CreateGeneratedAssetResult> {
    const filename = normalizeFilename(input.filename)
    const mime = skipPostUploadJobs
      ? input.mime || 'application/octet-stream'
      : (await detectAssetContentMime(input.bytes, input.mime, filename)) || 'application/octet-stream'
    const size = input.bytes.byteLength
    this.validateFilePolicy(filename, mime, Math.max(1, size))
    await this.ensureBucketExists()

    const checksum = createHash('sha256').update(input.bytes).digest('hex')
    const title = input.title?.trim() || titleFromFilename(filename)
    const actorId = input.actor_id || input.owner_id
    const actorType = input.actor_type ?? 'system'
    const now = new Date()
    const deduplicate = input.audit_source === 'chat_upload'
    let createdStoragePath: string | null = null

    const persisted = await this.db
      .transaction()
      .execute(async (trx) => {
        if (deduplicate) {
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenant_id}:${checksum}:${size}`}, 0))`.execute(
            trx
          )
          const targetSupport = resolveAssetTextExtractionSupport({ mime, filename })
          const existingCandidates = await trx
            .selectFrom('assets as asset')
            .innerJoin('asset_versions as version', (join) =>
              join
                .onRef('version.asset_id', '=', 'asset.id')
                .onRef('version.version_number', '=', 'asset.current_version')
            )
            .select([
              'asset.id as asset_id',
              'version.id as asset_version_id',
              'version.version_number',
              'version.storage_path',
              'version.filename',
              'version.mime',
            ])
            .where('asset.tenant_id', '=', input.tenant_id)
            .where('asset.deleted_at', 'is', null)
            .where('asset.no_ai_usage', '=', Boolean(input.no_ai_usage))
            .where('version.deleted_at', 'is', null)
            .where('version.checksum', '=', checksum)
            // The file of a mail stays with its mail. Only its text may be taken over (sameContentReading.ts).
            .where(sql<boolean>`NOT ${mailAttachmentAssetFlag('asset.id', input.tenant_id)}`)
            .where('version.size_bytes', '=', size)
            .where('version.status', 'not in', ['failed', 'deleted'])
            .orderBy('asset.created_at', 'asc')
            .execute()
          const existing = existingCandidates.find((candidate) => {
            const candidateSupport = resolveAssetTextExtractionSupport({
              mime: candidate.mime,
              filename: candidate.filename,
            })
            return (
              targetSupport.supported &&
              candidateSupport.supported &&
              targetSupport.format === candidateSupport.format
            )
          })

          if (existing) {
            return {
              asset_id: existing.asset_id,
              asset_version_id: existing.asset_version_id,
              version_number: existing.version_number,
              storage_path: existing.storage_path,
              dedup_reused: true,
            }
          }
        }

        const assetId = randomUUID()
        const assetVersionId = randomUUID()
        const versionNumber = 1
        const storagePath = this.buildStoragePath(input.tenant_id, assetId, versionNumber, filename)
        const supabase = getSupabaseServiceClient()
        const upload = await supabase.storage.from(ASSET_BUCKET).upload(storagePath, input.bytes, {
          contentType: mime,
          upsert: false,
        })
        if (upload.error) {
          throw new Error(upload.error.message || 'Failed to upload generated asset')
        }
        createdStoragePath = storagePath

        await trx
          .insertInto('assets')
          .values({
            id: assetId,
            tenant_id: input.tenant_id,
            owner_id: input.owner_id,
            title,
            description: input.description || null,
            original_filename: filename,
            mime,
            size_bytes: size,
            read_only: Boolean(input.read_only),
            no_ai_usage: Boolean(input.no_ai_usage),
            current_version: versionNumber,
            status: 'ready',
            created_at: now,
            updated_at: now,
            // Named only for a capture-derived file, so every other generated asset writes the
            // statement it always wrote.
            ...(input.work_capture_derived
              ? {
                  work_capture_id: input.work_capture_derived.capture_id,
                  work_capture_derived_from_asset_id: input.work_capture_derived.from_asset_id,
                }
              : {}),
          })
          .execute()

        await trx
          .insertInto('asset_versions')
          .values({
            id: assetVersionId,
            asset_id: assetId,
            version_number: versionNumber,
            storage_bucket: ASSET_BUCKET,
            storage_path: storagePath,
            filename,
            mime,
            size_bytes: size,
            checksum,
            metadata: {
              source: input.audit_source,
              ...(input.work_capture_derived
                ? { [AUDIO_CAPTURE_DERIVED_KEY_FIELD]: input.work_capture_derived.key }
                : {}),
            },
            status: 'ready',
            created_by: actorId,
            created_at: now,
            updated_at: now,
          })
          .execute()

        // In the same transaction: the file never exists without them.
        if (input.mail_links_of)
          await this.copyMailLinks(input.tenant_id, input.mail_links_of, assetId, trx)

        return {
          asset_id: assetId,
          asset_version_id: assetVersionId,
          version_number: versionNumber,
          storage_path: storagePath,
          dedup_reused: false,
        }
      })
      .catch(async (error) => {
        if (createdStoragePath) {
          await getSupabaseServiceClient()
            .storage.from(ASSET_BUCKET)
            .remove([createdStoragePath])
            .catch(() => undefined)
        }
        throw error
      })

    const assetId = persisted.asset_id
    const assetVersionId = persisted.asset_version_id
    const versionNumber = persisted.version_number

    await this.addEntityLinks(assetId, input.entity_links || [])

    if (input.source) {
      await this.db
        .insertInto('asset_sources')
        .values({
          asset_id: assetId,
          source_provider: input.source.source_provider,
          source_account_id: input.source.source_account_id || null,
          source_object_id: input.source.source_object_id,
          source_parent_type: input.source.source_parent_type || null,
          source_parent_id: input.source.source_parent_id || null,
        })
        .onConflict((oc) =>
          oc.columns(['source_provider', 'source_account_id', 'source_object_id']).doNothing()
        )
        .execute()
    }

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: assetId,
      asset_version_id: assetVersionId,
      action: 'upload',
      actor_id: actorId,
      actor_type: actorType,
      metadata: {
        mode: persisted.dedup_reused ? 'generated_asset_reused' : 'generated_asset',
        source: input.audit_source,
        filename,
        checksum,
        size_bytes: size,
      },
    })

    let inlineTextPrepared = false
    if (!persisted.dedup_reused && input.audit_source === 'chat_upload') {
      inlineTextPrepared = await this.tryPrepareChatUploadInline({
        userId: actorId,
        tenantId: input.tenant_id,
        assetId,
        assetVersionId,
        bytes: input.bytes,
        mime,
        filename,
      })
    }

    if (!persisted.dedup_reused && !skipPostUploadJobs) {
      await this.enqueuePostUploadJobs(input.tenant_id, assetId, assetVersionId, mime, filename, {
        skipTextExtract: inlineTextPrepared,
        chatUpload: input.audit_source === 'chat_upload',
      })
    }

    if (!skipIndexing) {
      void preparedObjectRegistrationService
        .registerAssetById(input.tenant_id, assetId)
        .catch((error) => {
          console.error('[AssetService] Failed to register generated asset', {
            tenantId: input.tenant_id,
            assetId,
            error,
          })
        })
      this.queueAssetKnowledgeRefresh(input.tenant_id, assetId, input.audit_source)
    }

    return {
      asset_id: assetId,
      asset_version_id: assetVersionId,
      version_number: versionNumber,
      filename,
      checksum,
      size_bytes: size,
      dedup_reused: persisted.dedup_reused,
    }
  }

  async finalizeIngest(input: FinalizeIngestInput, options: { skipBackgroundPreparation?: boolean } = {}): Promise<any> {
    const assetWithVersion = await this.getAssetVersionForFinalize(
      input.tenant_id,
      input.asset_id,
      input.asset_version_id
    )
    if (!assetWithVersion) {
      throw new Error('Asset/version not found')
    }

    const finalMime =
      input.detected_mime || assetWithVersion.version.mime || assetWithVersion.asset.mime
    this.validateFilePolicy(assetWithVersion.version.filename, finalMime, input.actual_size)

    await this.db
      .updateTable('asset_versions')
      .set({
        size_bytes: input.actual_size,
        checksum: input.checksum || null,
        mime: finalMime,
        status: 'uploaded',
        updated_at: new Date(),
      })
      .where('id', '=', input.asset_version_id)
      .execute()

    await this.db
      .updateTable('assets')
      .set({
        mime: finalMime,
        size_bytes: input.actual_size,
        current_version: assetWithVersion.version.version_number,
        status: 'uploaded',
        updated_at: new Date(),
      })
      .where('id', '=', input.asset_id)
      .execute()

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: input.asset_id,
      asset_version_id: input.asset_version_id,
      action: 'ingest_finalize',
      actor_id: null,
      actor_type: 'system',
      metadata: {
        actual_size: input.actual_size,
        mime: finalMime,
        checksum: input.checksum || null,
      },
    })

    if (!options.skipBackgroundPreparation) await this.enqueuePostUploadJobs(
      input.tenant_id,
      input.asset_id,
      input.asset_version_id,
      finalMime,
      assetWithVersion.version.filename
    )

    if (!options.skipBackgroundPreparation) void preparedObjectRegistrationService
      .registerAssetById(input.tenant_id, input.asset_id)
      .catch((error) => {
        console.error('[AssetService] Failed to register prepared asset after ingest', {
          tenantId: input.tenant_id,
          assetId: input.asset_id,
          error,
        })
      })
    if (!options.skipBackgroundPreparation) this.queueAssetKnowledgeRefresh(input.tenant_id, input.asset_id, 'asset_finalize_ingest')

    return this.getById(input.tenant_id, input.asset_id)
  }

  async createVersionUpload(
    input: {
      tenant_id: string
      actor_id: string
      asset_id: string
      filename: string
      mime: string
      size: number
    } & AssetMailboxScope
  ): Promise<InitUploadResult> {
    const ceilingBytes = await this.uploadCeilingBytes(input.tenant_id, input.mime, input.filename)
    this.validateFilePolicy(input.filename, input.mime, input.size, ceilingBytes)

    // The lookup comes before any storage work, so an asset the caller cannot name answers 404
    // without touching the bucket -- the same answer for a missing asset and a foreign attachment.
    const asset = await this.db
      .selectFrom('assets')
      .select(['id', 'tenant_id', 'read_only', 'work_capture_id'])
      .where('id', '=', input.asset_id)
      .where('tenant_id', '=', input.tenant_id)
      .where('deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('assets', input.mailbox_access))
      .executeTakeFirst()

    if (!asset) {
      throw new AssetNotFoundError()
    }

    if (asset.work_capture_id) throw new ConflictError('Capture attachment versions are immutable')

    if (asset.read_only) {
      throw new Error('Asset is read-only')
    }

    await this.ensureBucketExists()

    const currentMax = await this.db
      .selectFrom('asset_versions')
      .select(({ fn }) => fn.max<number>('version_number').as('max_version'))
      .where('asset_id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    const versionNumber = (currentMax?.max_version || 0) + 1
    const filename = normalizeFilename(input.filename)
    const storagePath = this.buildStoragePath(
      input.tenant_id,
      input.asset_id,
      versionNumber,
      filename
    )

    // INSERT ... SELECT from the writable asset: no version row is created for an asset that
    // stopped being the caller's after the lookup above.
    const version = await this.db
      .insertInto('asset_versions')
      .columns([
        'asset_id',
        'version_number',
        'storage_bucket',
        'storage_path',
        'filename',
        'mime',
        'size_bytes',
        'status',
        'created_by',
      ])
      .expression(
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
          .clearSelect()
          .select([
            'writable.id as asset_id',
            sql<number>`${versionNumber}::int`.as('version_number'),
            sql<string>`${ASSET_BUCKET}::text`.as('storage_bucket'),
            sql<string>`${storagePath}::text`.as('storage_path'),
            sql<string>`${filename}::text`.as('filename'),
            sql<string>`${input.mime}::text`.as('mime'),
            sql<number>`${input.size}::bigint`.as('size_bytes'),
            sql<string>`'uploading'`.as('status'),
            sql<string>`${input.actor_id}::uuid`.as('created_by'),
          ])
      )
      .returning(['id'])
      .executeTakeFirst()
    if (!version) {
      throw new AssetNotFoundError()
    }

    await this.db
      .updateTable('assets')
      .set({
        current_version: versionNumber,
        mime: input.mime,
        size_bytes: input.size,
        original_filename: filename,
        status: 'uploading',
        updated_at: new Date(),
      })
      .where(
        'id',
        'in',
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
      )
      .execute()

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: input.asset_id,
      asset_version_id: version.id,
      action: 'version_create',
      actor_id: input.actor_id,
      actor_type: 'user',
      metadata: {
        version_number: versionNumber,
      },
    })

    const supabase = getSupabaseServiceClient()
    const { data, error } = await supabase.storage
      .from(ASSET_BUCKET)
      .createSignedUploadUrl(storagePath)

    if (error || !data?.signedUrl) {
      throw new Error(error?.message || 'Failed to create signed upload URL')
    }

    return {
      asset_id: input.asset_id,
      asset_version_id: version.id,
      version_number: versionNumber,
      bucket: ASSET_BUCKET,
      storage_path: storagePath,
      signed_upload_url: data.signedUrl,
      signed_upload_token: data.token,
      max_size_bytes: ceilingBytes,
      resumable_recommended: input.size > RESUMABLE_THRESHOLD_BYTES,
    }
  }

  private humanAttachmentView(asset: any, version: any) {
    const versionInfo = version
      ? {
          id: version.id,
          asset_id: asset.id,
          version_number: version.version_number,
          filename: version.filename,
          mime: version.mime,
          size_bytes: version.size_bytes,
          checksum: version.checksum,
          status: version.status,
        }
      : null
    return {
      id: asset.id,
      title: version?.filename || asset.original_filename,
      original_filename: version?.filename || asset.original_filename,
      mime: version?.mime || asset.mime,
      size_bytes: version?.size_bytes ?? asset.size_bytes,
      status: asset.status,
      type: toAssetType(version?.mime || asset.mime),
      current_version: asset.current_version,
      read_only: true,
      attachment_access: 'read_only',
      current_version_info: versionInfo,
      is_audio_derived:
        Boolean(asset.work_capture_derived_from_asset_id) ||
        version?.metadata?.source === AUDIO_DERIVED_AUDIT_SOURCE,
    }
  }

  async list(input: ListAssetsInput): Promise<{
    items: any[]
    next_cursor: string | null
    attachment_access?: { available_count: number; unavailable_count: number }
  }> {
    const limit = Math.max(1, Math.min(input.limit || 25, 100))

    // The mailbox scope is part of the statement, ahead of the keyset and the LIMIT, so a page is
    // never short by the attachments it hides and the cursor walks only what the reader may see.
    let query = this.db
      .selectFrom('assets as a')
      .selectAll('a')
      .where('a.tenant_id', '=', input.tenant_id)
      .where('a.deleted_at', 'is', null)
      .$call(
        this.scopeAssetLookup(
          'a',
          input.mailbox_access,
          input.allow_human_attachment_read === true && !input.work_capture_id
        )
      )
      // Both markers come from the same statement; an unscoped (internal) read selects neither.
      .$if(input.mailbox_access !== undefined, (qb) =>
        qb.select([
          mailAttachmentAssetFlag('a.id', input.tenant_id).as('is_mail_attachment'),
          mailAttachmentAssetGrantRequiredFlag(
            { tenantId: 'a.tenant_id', assetId: 'a.id' },
            input.mailbox_access!
          ).as('mailbox_read_grant_required'),
        ])
      )

    // "The files of this capture" are its attachments: an attachment has a media slot, a file
    // derived from a recording (transcript, pieces) has none and is not listed here.
    if (input.work_capture_id)
      query = query
        .where('a.work_capture_id', '=', input.work_capture_id)
        .where('a.work_capture_slot_id', 'is not', null)

    if (input.type) {
      if (input.type === 'image') query = query.where('a.mime', 'like', 'image/%')
      if (input.type === 'audio') query = query.where('a.mime', 'like', 'audio/%')
      if (input.type === 'video') query = query.where('a.mime', 'like', 'video/%')
      if (input.type === 'document') {
        query = query.where((eb) =>
          eb.or([
            eb('a.mime', '=', 'application/pdf'),
            eb('a.mime', 'like', 'text/%'),
            eb('a.mime', 'like', '%officedocument%'),
            eb('a.mime', 'like', '%msword%'),
            eb('a.mime', 'like', '%spreadsheet%'),
            eb('a.mime', 'like', '%presentation%'),
          ])
        )
      }
      if (input.type === 'other') {
        query = query.where((eb) =>
          eb.and([
            eb('a.mime', 'not like', 'image/%'),
            eb('a.mime', 'not like', 'audio/%'),
            eb('a.mime', 'not like', 'video/%'),
            eb('a.mime', '!=', 'application/pdf'),
            eb('a.mime', 'not like', 'text/%'),
            eb('a.mime', 'not like', '%officedocument%'),
          ])
        )
      }
    }

    if (input.tag) {
      query = query.where(
        sql<boolean>`exists (
          select 1
          from asset_tag_map atm
          join asset_tags at on at.id = atm.tag_id
          where atm.asset_id = a.id
            and at.deleted_at is null
            and lower(at.name) = lower(${input.tag})
        )`
      )
    }

    if (input.folder_id) {
      query = query.where(
        sql<boolean>`exists (
          select 1
          from asset_folder_map afm
          join asset_folders af on af.id = afm.folder_id
          where afm.asset_id = a.id
            and af.deleted_at is null
            and afm.folder_id = ${input.folder_id}::uuid
        )`
      )
    }

    if (input.entity_type && input.entity_id) {
      query = query.where(
        sql<boolean>`(exists (
          select 1 from asset_entity_links ael
          where ael.asset_id = a.id
            and ael.entity_type = ${input.entity_type}
            and ael.entity_id = ${input.entity_id}::uuid
        ) OR (${input.allow_human_attachment_read === true && input.entity_type === 'task'} AND exists (
          select 1 from work_capture_attachment_grant g
          where g.asset_id = a.id AND g.task_id = ${input.entity_id}::uuid
            AND g.tenant_id = ${input.tenant_id}::uuid
            AND g.recipient_user_id = ${getDatabaseTenantContext()?.userId ?? null}::uuid
            AND g.revoked_at IS NULL
            AND public.can_read_work_capture_attachment_v1(g.asset_id, g.asset_version_id)
        )))`
      )
    }

    if (input.uploader) {
      query = query
        .where('a.owner_id', '=', input.uploader)
        .where(
          sql<boolean>`(a.work_capture_id IS NULL OR a.owner_id = ${getDatabaseTenantContext()?.userId ?? null}::uuid)`
        )
    }

    if (input.date_from) {
      query = query.where('a.created_at', '>=', input.date_from)
    }

    if (input.date_to) {
      query = query.where('a.created_at', '<=', input.date_to)
    }

    if (typeof input.size_min === 'number') {
      query = query.where('a.size_bytes', '>=', input.size_min)
    }

    if (typeof input.size_max === 'number') {
      query = query.where('a.size_bytes', '<=', input.size_max)
    }

    if (input.search && input.search.trim().length > 0) {
      const term = `%${input.search.trim()}%`
      query = query.where((eb) =>
        eb.or([
          sql<boolean>`((a.work_capture_id IS NULL OR a.owner_id = ${getDatabaseTenantContext()?.userId ?? null}::uuid) AND (a.title ilike ${term} OR a.description ilike ${term}))`,
          eb('a.original_filename', 'ilike', term),
          sql<boolean>`exists (
            select 1
            from asset_versions av
            join asset_text at on at.asset_version_id = av.id
            where av.asset_id = a.id
              and a.no_ai_usage = false
              and av.deleted_at is null
              and (a.work_capture_id IS NULL OR a.owner_id = ${getDatabaseTenantContext()?.userId ?? null}::uuid OR public.can_read_work_capture_attachment_v1(a.id, av.id))
              and at.text_plain ilike ${term}
          )`,
        ])
      )
    }

    if (input.cursor) {
      const decoded = decodeCursor(input.cursor)
      const cursorDate = new Date(decoded.created_at)
      if (Number.isNaN(cursorDate.getTime())) {
        throw new Error('Invalid cursor timestamp')
      }
      query = query.where((eb) =>
        eb.or([
          eb('a.created_at', '<', cursorDate),
          eb.and([eb('a.created_at', '=', cursorDate), eb('a.id', '<', decoded.id)]),
        ])
      )
    }

    const rows = await query
      .orderBy('a.created_at', 'desc')
      .orderBy('a.id', 'desc')
      .limit(limit + 1)
      .execute()

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows

    const ownerVisibleIds = pageRows
      .filter((row) => !row.work_capture_id || row.owner_id === getDatabaseTenantContext()?.userId)
      .map((row) => row.id)
    const [tags, folders, links, currentVersions, deletedMailSources] = await Promise.all([
      this.getTagsByAssetIds(ownerVisibleIds),
      this.getFoldersByAssetIds(ownerVisibleIds),
      this.getLinksByAssetIds(ownerVisibleIds),
      this.getCurrentVersionsByAsset(pageRows),
      this.getDeletedMailSourcesByAssetIds(input.tenant_id, pageRows.map((row) => row.id), input.mailbox_access),
    ])
    const captureVersionIds = pageRows
      .filter((row) => row.work_capture_id && row.owner_id === getDatabaseTenantContext()?.userId)
      .flatMap((row) => {
        const version = currentVersions.get(row.id)
        return version ? [version.id] : []
      })
    const transcripts = captureVersionIds.length
      ? await this.db
          .selectFrom('asset_text')
          .select(['asset_version_id', 'coverage_status', 'metadata_json', 'char_count'])
          .where('asset_version_id', 'in', captureVersionIds)
          .execute()
      : []
    const transcriptByVersion = new Map(
      transcripts
        .filter(
          (row) =>
            row.coverage_status === 'complete_for_request' &&
            row.metadata_json?.provenance === 'voice_input.transcription' &&
            row.metadata_json?.output_truncated === false &&
            row.metadata_json?.asset_version_id === row.asset_version_id
        )
        .map((row) => [
          row.asset_version_id,
          {
            asset_version_id: row.asset_version_id,
            provenance: 'voice_input.transcription',
            coverage: 'complete',
            empty: Number(row.char_count) === 0,
            model_used:
              typeof row.metadata_json?.model === 'string' ? row.metadata_json.model : null,
            fallback_used: row.metadata_json?.fallback_used === true,
            variants: Array.isArray(row.metadata_json?.variants) ? row.metadata_json.variants : [],
          },
        ])
    )
    const thumbnailByVersion = new Map<string, any>()
    if (
      input.mailbox_access !== undefined &&
      currentVersions.size > 0 &&
      ownerVisibleIds.length > 0
    ) {
      const thumbnailRows = await this.db
        .selectFrom('asset_derivatives')
        .select([
          'id',
          'asset_version_id',
          'variant',
          'status',
          'mime',
          'width',
          'height',
          'size_bytes',
          'metadata',
        ])
        .where(
          'asset_version_id',
          'in',
          [...currentVersions.values()]
            .filter((version) => ownerVisibleIds.includes(version.asset_id))
            .map((version) => version.id)
        )
        .where('variant', '=', THUMBNAIL_VARIANT)
        .execute()
      for (const thumbnail of thumbnailRows) {
        if (isReadyThumbnailDerivative(thumbnail)) {
          thumbnailByVersion.set(thumbnail.asset_version_id, thumbnail)
        }
      }
    }

    const items = pageRows.map((scopedRow) => {
      const { row, visibility } = splitMailAttachmentFlag(scopedRow)
      const currentVersion = currentVersions.get(row.id) || null
      if (row.work_capture_id && row.owner_id !== getDatabaseTenantContext()?.userId) {
        return this.humanAttachmentView(row, currentVersion)
      }
      const { metadata: currentMetadata, ...currentVersionFields } = currentVersion || {}
      const currentVersionInfo = currentVersion
        ? {
            ...currentVersionFields,
            ...(row.work_capture_id
              ? { metadata: { capture_media: currentMetadata?.capture_media } }
              : {}),
          }
        : null
      const sourceSize = Number(currentVersion?.size_bytes)
      // The page's asset lookup carries the same mailbox scope as createDownloadUrl, and this
      // current-version row was fetched in the existing batch. Never mint from asset metadata
      // alone, or for an internal list that did not resolve a requesting user's mailbox scope.
      const originalImageUrl =
        input.mailbox_access !== undefined &&
        !row.work_capture_id &&
        row.status === 'ready' &&
        currentVersion?.status === 'ready' &&
        ['image/png', 'image/jpeg'].includes(normalizeMime(row.mime)) &&
        ['image/png', 'image/jpeg'].includes(normalizeMime(currentVersion.mime)) &&
        Number.isSafeInteger(sourceSize) &&
        sourceSize > 0 &&
        sourceSize <= MAX_LIST_IMAGE_BYTES
          ? signedAssetFileUrl({
              tenant_id: input.tenant_id,
              user_id: getDatabaseTenantContext()?.userId || undefined,
              asset_id: row.id,
              asset_version_id: currentVersion.id,
              version_number: currentVersion.version_number,
              filename: currentVersion.filename,
              exp: Math.floor(Date.now() / 1000) + DEFAULT_SIGNED_URL_TTL_SECONDS,
              ...mailboxReadGrantTokenAuthority(scopedRow, input.mailbox_access),
            })
          : undefined
      const thumbnailImageUrl =
        input.mailbox_access !== undefined &&
        !row.work_capture_id &&
        row.status === 'ready' &&
        currentVersion?.status === 'ready' &&
        thumbnailByVersion.has(currentVersion.id)
          ? signedAssetFileUrl({
              tenant_id: input.tenant_id,
              user_id: getDatabaseTenantContext()?.userId || undefined,
              asset_id: row.id,
              asset_version_id: currentVersion.id,
              version_number: currentVersion.version_number,
              filename: currentVersion.filename,
              variant: THUMBNAIL_VARIANT,
              derivative_id: thumbnailByVersion.get(currentVersion.id).id,
              exp: Math.floor(Date.now() / 1000) + DEFAULT_SIGNED_URL_TTL_SECONDS,
              ...mailboxReadGrantTokenAuthority(scopedRow, input.mailbox_access),
            })
          : undefined
      return {
        ...row,
        deleted_mail_sources: deletedMailSources.get(row.id) || [],
        type: toAssetType(row.mime),
        tags: tags.get(row.id) || [],
        folders: folders.get(row.id) || [],
        entity_links: links.get(row.id) || [],
        current_version_info: currentVersionInfo,
        is_audio_derived:
          Boolean(row.work_capture_derived_from_asset_id) ||
          currentMetadata?.source === AUDIO_DERIVED_AUDIT_SOURCE,
        ...(row.work_capture_id
          ? {
              media_transcript: currentVersion
                ? gateTranscriptVariants(transcriptByVersion.get(currentVersion.id) || null, row)
                : null,
            }
          : {}),
        ...(originalImageUrl ? { original_image_url: originalImageUrl } : {}),
        ...(thumbnailImageUrl ? { thumbnail_image_url: thumbnailImageUrl } : {}),
        ...visibility,
      }
    })

    const next = hasMore ? pageRows[pageRows.length - 1] : null
    const attachmentSummary =
      input.allow_human_attachment_read === true && input.entity_type === 'task' && input.entity_id
        ? (
            await sql<{ available_count: string | number; unavailable_count: string | number }>`
          SELECT available_count, unavailable_count
          FROM public.work_capture_task_attachment_summary_v1(${input.entity_id}::uuid)
        `.execute(this.db)
          ).rows[0]
        : undefined

    return {
      ...(attachmentSummary
        ? {
            attachment_access: {
              available_count: Number(attachmentSummary.available_count),
              unavailable_count: Number(attachmentSummary.unavailable_count),
            },
          }
        : {}),
      items,
      next_cursor: next
        ? encodeCursor({
            created_at: next.created_at.toISOString(),
            id: next.id,
          })
        : null,
    }
  }

  async listFolders(tenantId: string): Promise<any[]> {
    return this.db
      .selectFrom('asset_folders')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('name', 'asc')
      .execute()
  }

  async createFolder(input: CreateFolderInput): Promise<any> {
    const name = input.name.trim()
    if (!name) {
      throw new Error('Folder name is required')
    }

    if (input.parent_id) {
      const parent = await this.db
        .selectFrom('asset_folders')
        .select(['id'])
        .where('tenant_id', '=', input.tenant_id)
        .where('id', '=', input.parent_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()

      if (!parent) {
        throw new Error('Parent folder not found')
      }
    }

    const row = await this.db
      .insertInto('asset_folders')
      .values({
        tenant_id: input.tenant_id,
        parent_id: input.parent_id || null,
        name,
        created_by: input.actor_id,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return row
  }

  async placeChatUpload(input: PlaceChatUploadInput): Promise<{
    folder_id: string
    tag_id: string
  }> {
    const asset = await this.db
      .selectFrom('assets')
      .select(['id'])
      .where('id', '=', input.asset_id)
      .where('tenant_id', '=', input.tenant_id)
      .where('deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('assets', undefined))
      .executeTakeFirst()

    if (!asset) {
      throw new Error('Asset not found')
    }

    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenant_id}:chat-uploads-placement`}, 0))`.execute(
        trx
      )

      const existingFolder = await trx
        .selectFrom('asset_folders')
        .select(['id'])
        .where('tenant_id', '=', input.tenant_id)
        .where('parent_id', 'is', null)
        .where(sql<boolean>`lower(name) = lower(${'chat-uploads'})`)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      const folderId =
        existingFolder?.id ||
        (
          await trx
            .insertInto('asset_folders')
            .values({
              tenant_id: input.tenant_id,
              parent_id: null,
              name: 'chat-uploads',
              created_by: input.actor_id,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id

      const existingTag = await trx
        .selectFrom('asset_tags')
        .select(['id'])
        .where('tenant_id', '=', input.tenant_id)
        .where(sql<boolean>`lower(name) = lower(${'chat-upload'})`)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      const tagId =
        existingTag?.id ||
        (
          await trx
            .insertInto('asset_tags')
            .values({
              tenant_id: input.tenant_id,
              name: 'chat-upload',
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id

      await Promise.all([
        trx
          .insertInto('asset_folder_map')
          .values({
            asset_id: input.asset_id,
            folder_id: folderId,
          })
          .onConflict((oc) => oc.columns(['asset_id', 'folder_id']).doNothing())
          .execute(),
        trx
          .insertInto('asset_tag_map')
          .values({
            asset_id: input.asset_id,
            tag_id: tagId,
          })
          .onConflict((oc) => oc.columns(['asset_id', 'tag_id']).doNothing())
          .execute(),
        trx
          .insertInto('asset_entity_links')
          .values({
            asset_id: input.asset_id,
            entity_type: 'chat_thread',
            entity_id: input.thread_id,
          })
          .onConflict((oc) => oc.columns(['asset_id', 'entity_type', 'entity_id']).doNothing())
          .execute(),
      ])

      return {
        folder_id: folderId,
        tag_id: tagId,
      }
    })
  }

  async getById(
    tenantId: string,
    assetId: string,
    scope: AssetMailboxScope & { allow_human_attachment_read?: boolean } = {}
  ): Promise<any> {
    const scopedAsset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', assetId)
      .where('deleted_at', 'is', null)
      .$call(
        this.scopeAssetLookup(
          'assets',
          scope.mailbox_access,
          scope.allow_human_attachment_read === true
        )
      )
      .$if(scope.mailbox_access !== undefined, (qb) =>
        qb.select([
          mailAttachmentAssetFlag('assets.id', tenantId).as('is_mail_attachment'),
          mailAttachmentAssetGrantRequiredFlag(
            { tenantId: 'assets.tenant_id', assetId: 'assets.id' },
            scope.mailbox_access!
          ).as('mailbox_read_grant_required'),
        ])
      )
      .executeTakeFirst()

    if (!scopedAsset) {
      throw new AssetNotFoundError()
    }
    const { row: asset, visibility } = splitMailAttachmentFlag(scopedAsset)
    // Never spread stored subjects into a response before checking each source mailbox.
    const deletedMailSources = await this.getDeletedMailSourcesByAssetIds(tenantId, [assetId], scope.mailbox_access)
    const visibleDeletedMailSources = deletedMailSources.get(assetId) || []
    if (asset.work_capture_id && asset.owner_id !== getDatabaseTenantContext()?.userId) {
      const version = await this.db
        .selectFrom('asset_versions')
        .select(['id', 'version_number', 'filename', 'mime', 'size_bytes', 'status'])
        .where('asset_id', '=', asset.id)
        .where('version_number', '=', asset.current_version)
        .where('deleted_at', 'is', null)
        .where(
          sql<boolean>`public.can_read_work_capture_attachment_v1(${asset.id}::uuid, asset_versions.id)`
        )
        .executeTakeFirst()
      if (!version) throw new AssetNotFoundError()
      const text =
        asset.processing_authorized_at && !asset.no_ai_usage
          ? await this.db
              .selectFrom('asset_text')
              .select([
                'asset_version_id',
                'text_plain',
                'text_source',
                'coverage_status',
                'char_count',
              ])
              .where('asset_version_id', '=', version.id)
              .executeTakeFirst()
          : undefined
      return {
        ...this.humanAttachmentView(asset, version),
        versions: [this.humanAttachmentView(asset, version).current_version_info],
        text: text ? [text] : [],
        current_text: text || null,
      }
    }

    const [versions, tags, folders, links, text, extractionAttempts, derivatives] =
      await Promise.all([
        this.db
          .selectFrom('asset_versions')
          .selectAll()
          .where('asset_id', '=', asset.id)
          .where('deleted_at', 'is', null)
          .orderBy('version_number', 'desc')
          .execute(),
        this.getTagsByAssetIds([asset.id]),
        this.getFoldersByAssetIds([asset.id]),
        this.getLinksByAssetIds([asset.id]),
        this.db
          .selectFrom('asset_text as at')
          .innerJoin('asset_versions as av', 'av.id', 'at.asset_version_id')
          .select([
            'at.asset_version_id',
            'at.text_plain',
            'at.text_source',
            'at.confidence',
            'at.coverage_status',
            'at.metadata_json',
            'at.created_at',
            'at.updated_at',
            sql<number>`length(regexp_replace(trim(at.text_plain), '\\s+', ' ', 'g'))`.as(
              'normalized_char_count'
            ),
          ])
          .where('av.asset_id', '=', asset.id)
          .execute(),
        this.db
          .selectFrom('asset_text_extraction_attempt')
          .select([
            'id',
            'asset_id',
            'asset_version_id',
            'asset_processing_job_id',
            'source',
            'status',
            'quality_state',
            'char_count',
            'normalized_char_count',
            'page_count',
            'confidence',
            'warnings_json',
            'errors_json',
            'metadata',
            'started_at',
            'finished_at',
            'created_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('asset_id', '=', asset.id)
          .orderBy('created_at', 'desc')
          .limit(10)
          .execute(),
        this.db
          .selectFrom('asset_derivatives as ad')
          .innerJoin('asset_versions as av', 'av.id', 'ad.asset_version_id')
          .selectAll('ad')
          .where('av.asset_id', '=', asset.id)
          .execute(),
      ])

    const currentVersion = versions.find(
      (version) => version.version_number === asset.current_version
    )
    const thumbnail = derivatives.find(
      (derivative) =>
        derivative.asset_version_id === currentVersion?.id && isReadyThumbnailDerivative(derivative)
    )
    const thumbnailImageUrl =
      scope.mailbox_access !== undefined &&
      !asset.work_capture_id &&
      asset.status === 'ready' &&
      currentVersion?.status === 'ready' &&
      thumbnail
        ? signedAssetFileUrl({
            tenant_id: tenantId,
            asset_id: asset.id,
            asset_version_id: currentVersion.id,
            version_number: currentVersion.version_number,
            filename: currentVersion.filename,
            variant: THUMBNAIL_VARIANT,
            derivative_id: thumbnail.id,
            exp: Math.floor(Date.now() / 1000) + DEFAULT_SIGNED_URL_TTL_SECONDS,
            ...mailboxReadGrantTokenAuthority(scopedAsset, scope.mailbox_access),
          })
        : undefined
    const currentText =
      text.find((row) => row.asset_version_id === currentVersion?.id) || text[0] || null

    return {
      ...asset,
      deleted_mail_sources: visibleDeletedMailSources,
      type: toAssetType(asset.mime),
      versions,
      ...(asset.work_capture_id
        ? {
            media_transcript:
              currentText &&
              currentText.asset_version_id === currentVersion?.id &&
              currentText.coverage_status === 'complete_for_request' &&
              currentText.metadata_json?.provenance === 'voice_input.transcription' &&
              currentText.metadata_json?.output_truncated === false &&
              currentText.metadata_json?.asset_version_id === currentVersion?.id
                ? {
                    asset_version_id: currentVersion.id,
                    provenance: 'voice_input.transcription',
                    coverage: 'complete',
                    empty: currentText.text_plain.length === 0,
                    model_used:
                      typeof currentText.metadata_json?.model === 'string'
                        ? currentText.metadata_json.model
                        : null,
                    fallback_used: currentText.metadata_json?.fallback_used === true,
                    // Same consent rule as the transcript text: withdrawn or AI use off = none.
                    variants:
                      captureDerivedTextReadable(asset) &&
                      Array.isArray(currentText.metadata_json?.variants)
                        ? currentText.metadata_json.variants
                        : [],
                  }
                : null,
          }
        : {}),
      tags: tags.get(asset.id) || [],
      folders: folders.get(asset.id) || [],
      entity_links: await this.withEntityLinkLabels(tenantId, links.get(asset.id) || []),
      // `variants` (per-model transcript texts) leave only through `media_transcript`, under its
      // consent gate; the raw metadata of text rows and attempts never carries them out.
      // Text derived from a Work capture (its transcript) is readable under the same rule as the
      // capture transcript reader: owner, consent standing, AI use not switched off. Other
      // assets are unaffected.
      text:
        !asset.work_capture_id || captureDerivedTextReadable(asset)
          ? text.map((row) => ({
              ...row,
              metadata_json: withoutTranscriptVariants(row.metadata_json),
            }))
          : [],
      current_text:
        currentText && (!asset.work_capture_id || captureDerivedTextReadable(asset))
          ? {
              asset_version_id: currentText.asset_version_id,
              text_plain: currentText.text_plain,
              text_source: currentText.text_source,
              coverage_status: currentText.coverage_status,
              metadata_json: withoutTranscriptVariants(currentText.metadata_json),
              confidence: currentText.confidence,
              normalized_char_count: Number(currentText.normalized_char_count ?? 0) || 0,
              created_at: currentText.created_at,
              updated_at: currentText.updated_at,
            }
          : null,
      extraction_attempts: extractionAttempts.map((attempt) => ({
        ...attempt,
        metadata: withoutTranscriptVariants(attempt.metadata),
      })),
      derivatives,
      ...(thumbnailImageUrl ? { thumbnail_image_url: thumbnailImageUrl } : {}),
      ...visibility,
    }
  }

  /**
   * Resolves the source message time for a private mail attachment inside the acting user's
   * mailbox scope. The parent message is the occurrence authority for bounded reads; asset and
   * attachment ingestion timestamps are deliberately not fallbacks. One stored asset may occur in
   * several authorized messages, so the complete parent set is returned without a result cap.
   */
  async getAuthorizedMailAttachmentOccurrence(
    tenantId: string,
    assetId: string,
    mailboxAccess: PreparedObjectMailboxAccess
  ): Promise<Array<{ email_message_id: string; occurred_at: Date | null }> | null> {
    const owner = mailboxAccess.mailboxOwnerUserId
    if (mailboxAccess.tenantId !== tenantId || !owner || !mailboxAccess.hasActiveMailbox) {
      return null
    }
    const result = await sql<{ email_message_id: string; occurred_at: Date | null }>`
      WITH parent_messages AS (
        SELECT parent.id AS email_message_id,
               COALESCE(parent.sent_at, parent.received_at) AS occurred_at
        FROM public.email_attachment attachment
        JOIN public.email_message parent ON parent.id = attachment.email_message_id
        WHERE attachment.tenant_id = ${tenantId}::uuid
          AND attachment.asset_id = ${assetId}::uuid
          AND attachment.deleted_at IS NULL
          AND parent.deleted_at IS NULL
        UNION
        SELECT parent.id AS email_message_id,
               COALESCE(parent.sent_at, parent.received_at) AS occurred_at
        FROM public.asset_sources source
        JOIN public.email_message parent ON parent.id = source.source_parent_id
        WHERE source.asset_id = ${assetId}::uuid
          AND source.source_parent_type = 'email_message'
          AND parent.deleted_at IS NULL
        UNION
        SELECT parent.id AS email_message_id,
               COALESCE(parent.sent_at, parent.received_at) AS occurred_at
        FROM public.asset_sources source
        JOIN public.email_attachment attachment ON attachment.id = source.source_parent_id
        JOIN public.email_message parent ON parent.id = attachment.email_message_id
        WHERE source.asset_id = ${assetId}::uuid
          AND source.source_parent_type = 'email_attachment'
          AND attachment.tenant_id = ${tenantId}::uuid
          AND attachment.deleted_at IS NULL
          AND parent.deleted_at IS NULL
      )
      SELECT parent.email_message_id, parent.occurred_at
      FROM parent_messages parent
      WHERE EXISTS (
          SELECT 1
          FROM public.assets asset
          WHERE asset.id = ${assetId}::uuid
            AND asset.tenant_id = ${tenantId}::uuid
            AND asset.deleted_at IS NULL
        )
        AND EXISTS (
          SELECT 1
          FROM public.email_message scoped_message
          JOIN public.integration_account mailbox
            ON mailbox.id = scoped_message.source_account_id
           AND mailbox.tenant_id = scoped_message.tenant_id
           AND mailbox.user_id = scoped_message.user_id
          WHERE scoped_message.id = parent.email_message_id
            AND scoped_message.tenant_id = ${tenantId}::uuid
            AND scoped_message.user_id = ${owner}::uuid
            AND ${mailboxReadAccountPredicate('mailbox', owner, false)}
        )
      ORDER BY parent.occurred_at ASC NULLS LAST, parent.email_message_id ASC
    `.execute(this.db)
    return result.rows
  }

  async findGeneratedAssetBySource(input: {
    tenant_id: string
    source: AssetSourceInput
  }): Promise<GeneratedAssetLookupResult | null> {
    return this.findBySource(input.tenant_id, input.source)
  }

  async findGeneratedAssetByChecksum(input: {
    tenant_id: string
    filename: string
    mime: string
    checksum: string
  }): Promise<GeneratedAssetLookupResult | null> {
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select([
        'a.id as asset_id',
        'av.id as asset_version_id',
        'av.version_number as version_number',
        'av.storage_path as storage_path',
        'av.status as version_status',
      ])
      .where('a.tenant_id', '=', input.tenant_id)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where('a.original_filename', '=', normalizeFilename(input.filename))
      .where('av.mime', '=', input.mime)
      .where('av.checksum', '=', input.checksum)
      .where(sql<boolean>`NOT ${mailAttachmentAssetFlag('a.id', input.tenant_id)}`)
      // Internal render recovery may reuse private Artifact backing; public lookups cannot.
      .where(internalToolBrokerResultExclusionPredicate('a.id'))
      .orderBy('a.created_at', 'asc')
      .executeTakeFirst()

    if (!row) return null
    return {
      asset_id: row.asset_id,
      asset_version_id: row.asset_version_id,
      version_number: row.version_number,
      storage_path: row.storage_path,
      version_status: row.version_status,
    }
  }

  /**
   * Checks only current, readable assets owned by this actor. The migration index is required:
   * until it exists this returns unavailable rather than allowing an unindexed tenant lookup.
   */
  async findDuplicateAsset(
    input: DuplicateAssetLookupInput
  ): Promise<DuplicateAssetLookupResult> {
    const comparableFingerprint =
      input.fingerprint &&
      input.fingerprint_kind === 'full_sha256' &&
      /^[a-f0-9]{64}$/i.test(input.fingerprint)
        ? input.fingerprint.toLowerCase()
        : null
    if (input.fingerprint_authority === 'server' && comparableFingerprint === null) {
      return { status: 'unavailable', matches: [], matches_count: 0 }
    }
    const authoritativeFingerprint =
      input.fingerprint_authority === 'server' ? comparableFingerprint : null
    const lookupFingerprint = comparableFingerprint
    const indexName =
      lookupFingerprint !== null
        ? 'idx_asset_versions_checksum_size'
        : 'idx_assets_tenant_owner_filename_current'
    const index = await sql<{ present: boolean }>`SELECT to_regclass(${`public.${indexName}`}) IS NOT NULL AS present`.execute(this.db)
    if (!index.rows[0]?.present) {
      return { status: 'unavailable', matches: [], matches_count: 0 }
    }
    const query = this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .where('a.tenant_id', '=', input.tenant_id)
      .where('a.owner_id', '=', input.actor_id)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where('av.status', 'in', ['uploaded', 'ready'])
      .where('av.size_bytes', '=', input.size_bytes)
      .$if(lookupFingerprint !== null, (qb) => qb.where('av.checksum', '=', lookupFingerprint))
      .$if(lookupFingerprint === null, (qb) =>
        qb
          .where('a.original_filename', '=', normalizeFilename(input.name))
          .$if(input.mime != null, (named) => named.where('av.mime', '=', input.mime!))
      )
      .$if(input.exclude_asset_id !== undefined, (qb) =>
        qb.where('a.id', '!=', input.exclude_asset_id!)
      )
      .$call(this.scopeAssetLookup('a', input.mailbox_access))

    const rows = await query
        .select([
          'a.id as asset_id',
          'a.title as title',
          'a.original_filename as original_filename',
          'a.created_at as created_at',
          'av.mime as mime',
          'av.size_bytes as size_bytes',
        ])
        .orderBy('a.created_at', 'desc')
        .orderBy('a.id', 'desc')
        .execute()
    return {
      status: 'checked',
      matches_count: rows.length,
      matches: rows.map((row) => ({
        asset_id: row.asset_id,
        name: row.title?.trim() || row.original_filename,
        uploaded_at: row.created_at.toISOString(),
        mime: row.mime,
        size_bytes: Number(row.size_bytes ?? input.size_bytes),
        confidence:
          authoritativeFingerprint !== null && lookupFingerprint !== null ? 'exact' : 'probable',
      })),
    }
  }

  private async duplicateOfUploadedAsset(input: {
    tenant_id: string
    actor_id: string
    asset_id: string
    name: string
    size_bytes: number
    mime: string | null
    checksum: string | null
    mailbox_access?: PreparedObjectMailboxAccess
  }): Promise<{
    duplicate_check_status: DuplicateAssetLookupResult['status']
    duplicate_of: Pick<DuplicateAssetMatch, 'asset_id' | 'name' | 'uploaded_at'> | null
  }> {
    let result: DuplicateAssetLookupResult
    try {
      result = await this.findDuplicateAsset({
        tenant_id: input.tenant_id,
        actor_id: input.actor_id,
        name: input.name,
        size_bytes: input.size_bytes,
        mime: input.mime,
        fingerprint: input.checksum,
        fingerprint_kind: 'full_sha256',
        fingerprint_authority: 'server',
        exclude_asset_id: input.asset_id,
        mailbox_access: input.mailbox_access,
      })
    } catch {
      // Upload bytes and their DAM row are already committed. A best-effort duplicate hint must
      // never turn that successful write into a failed response or trigger upload cleanup.
      return { duplicate_check_status: 'unavailable', duplicate_of: null }
    }
    return {
      duplicate_check_status: result.status,
      duplicate_of: result.matches[0]
        ? {
            asset_id: result.matches[0].asset_id,
            name: result.matches[0].name,
            uploaded_at: result.matches[0].uploaded_at,
          }
        : null,
    }
  }

  /** Chat bytes follow the same conversation access as uploads, including unsent drafts. */
  private async assertChatFileAccess(input: {
    asset_id: string
    tenant_id: string
    user_id?: string
    actor_tenant_id?: string
  }): Promise<boolean> {
    const threads = await assetRepository.chatFileThreads(
      sql`${input.asset_id}::uuid`, input.tenant_id
    ).execute(this.db)
    if (threads.rows.length === 0) return false
    if (input.user_id && input.actor_tenant_id === input.tenant_id) {
      const access = new ChatUploadService(this.db)
      for (const thread of threads.rows) {
        try {
          await access.assertThreadAccess({
            tenant_id: input.tenant_id,
            user_id: input.user_id,
            thread_id: thread.thread_id,
          })
          return true
        } catch (error) {
          if (!(error instanceof OperationError) || error.code !== 'NOT_FOUND') throw error
        }
      }
    }
    throw new OperationError('No access to this chat file', 'CHAT_PERMISSION_DENIED', 403)
  }

  async createDownloadUrl(
    input: {
      tenant_id: string
      actor_id: string
      asset_id: string
      version?: number
      ttl_seconds?: number
      /** The ready 256 px thumbnail of the current version, or a screen-sized preview of the original. */
      variant?: typeof THUMBNAIL_VARIANT | typeof PREVIEW_VARIANT
      allow_human_attachment_read?: boolean
    } & AssetMailboxScope
  ): Promise<{
    url: string
    expires_in: number
    asset_id: string
    version_number: number
    filename: string
    requires_auth: boolean
  }> {
    const asset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .$call(
        this.scopeAssetLookup(
          'assets',
          input.mailbox_access,
          input.allow_human_attachment_read === true
        )
      )
      .$if(input.mailbox_access !== undefined, (qb) =>
        qb.select(
          mailAttachmentAssetGrantRequiredFlag(
            { tenantId: 'assets.tenant_id', assetId: 'assets.id' },
            input.mailbox_access!
          ).as('mailbox_read_grant_required')
        )
      )
      .executeTakeFirst()

    if (!asset) {
      throw new AssetNotFoundError()
    }

    if (asset.work_capture_id && input.actor_id !== getDatabaseTenantContext()?.userId) {
      throw new AssetNotFoundError()
    }
    const requiresAuth = await this.assertChatFileAccess({
      asset_id: asset.id,
      tenant_id: input.tenant_id,
      user_id: input.actor_id,
      actor_tenant_id: input.tenant_id,
    })
    const versionNumber = input.version || asset.current_version

    const version = await this.db
      .selectFrom('asset_versions')
      .selectAll()
      .where('asset_id', '=', input.asset_id)
      .where('version_number', '=', versionNumber)
      .where('deleted_at', 'is', null)
      .where(
        sql<boolean>`(${asset.work_capture_id === null || asset.owner_id === getDatabaseTenantContext()?.userId} OR public.can_read_work_capture_attachment_v1(${asset.id}::uuid, asset_versions.id))`
      )
      .executeTakeFirst()

    if (!version) {
      throw new Error('Asset version not found')
    }

    const thumbnail =
      input.variant === THUMBNAIL_VARIANT &&
      asset.status === 'ready' &&
      version.status === 'ready' &&
      version.version_number === asset.current_version
        ? await this.db
            .selectFrom('asset_derivatives')
            .selectAll()
            .where('asset_version_id', '=', version.id)
            .where('variant', '=', THUMBNAIL_VARIANT)
            .executeTakeFirst()
        : undefined
    if (input.variant === THUMBNAIL_VARIANT && !isReadyThumbnailDerivative(thumbnail)) {
      throw new AssetNotFoundError('Asset file not found')
    }

    const ttl = Math.max(30, Math.min(input.ttl_seconds || DEFAULT_SIGNED_URL_TTL_SECONDS, 3600))
    const url = signedAssetFileUrl({
      tenant_id: input.tenant_id,
      user_id: input.actor_id,
      asset_id: asset.id,
      asset_version_id: version.id,
      version_number: version.version_number,
      filename: version.filename,
      ...(thumbnail ? { variant: THUMBNAIL_VARIANT, derivative_id: thumbnail.id } : {}),
      ...(input.variant === PREVIEW_VARIANT ? { variant: PREVIEW_VARIANT } : {}),
      exp: Math.floor(Date.now() / 1000) + ttl,
      ...mailboxReadGrantTokenAuthority(asset, input.mailbox_access),
    })

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: asset.id,
      asset_version_id: version.id,
      action: 'download',
      actor_id: input.actor_id,
      actor_type: 'user',
      metadata: {
        ttl,
        mode: thumbnail
          ? 'core_signed_thumbnail'
          : input.variant === PREVIEW_VARIANT
            ? 'core_signed_preview'
            : 'core_signed_download',
      },
    })

    return {
      url,
      expires_in: ttl,
      requires_auth: requiresAuth,
      asset_id: asset.id,
      version_number: version.version_number,
      filename: version.filename,
    }
  }

  async getDownloadFileByToken(input: {
    asset_id: string
    token: string
    user_id?: string
    tenant_id?: string
    allow_human_attachment_read?: boolean
  }): Promise<{
    bytes: Buffer
    filename: string
    mime: string
    size_bytes: number | null
    is_thumbnail?: boolean
  }> {
    const payload = verifyAssetDownloadToken(input.token)
    if (payload.asset_id !== input.asset_id) {
      throw new Error('Invalid download token')
    }

    // Ordinary assets keep their short-lived bearer-token read. Capture bytes require the
    // authenticated owner or exact live human recipient again before any storage access.
    const row = await runWithDatabaseTenantContext(
      { tenantId: payload.tenant_id, userId: payload.user_id },
      async () => {
        const grantAccess = payload.mailbox_read_grant_required
          ? await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
              tenantId: payload.tenant_id,
              userId: payload.user_id,
            })
          : undefined
        return this.db
          .selectFrom('assets as a')
          .innerJoin('asset_versions as av', (join) =>
            join
              .onRef('av.asset_id', '=', 'a.id')
              .on('av.version_number', '=', payload.version_number)
          )
          .select([
            'a.id as asset_id',
            'a.work_capture_id',
            'a.owner_id',
            'a.tenant_id as tenant_id',
            'a.status as asset_status',
            'a.current_version as current_version',
            'av.id as asset_version_id',
            'av.status as version_status',
            'av.storage_bucket as storage_bucket',
            'av.storage_path as storage_path',
            'av.filename as filename',
            'av.mime as mime',
            'av.size_bytes as size_bytes',
          ])
          .where('a.id', '=', payload.asset_id)
          .where('a.tenant_id', '=', payload.tenant_id)
          .where('a.deleted_at', 'is', null)
          .where('av.id', '=', payload.asset_version_id)
          .where('av.deleted_at', 'is', null)
          .where(
            sql<boolean>`(a.work_capture_id IS NULL OR (${input.user_id ?? null}::uuid = ${payload.user_id ?? null}::uuid AND ${input.tenant_id ?? null}::uuid = a.tenant_id AND (a.owner_id = ${input.user_id ?? null}::uuid OR public.can_read_work_capture_attachment_v1(a.id, av.id))))`
          )
          .$call(
            this.scopeAssetLookup('a', grantAccess, input.allow_human_attachment_read === true)
          )
          .executeTakeFirst()
      }
    )

    if (
      !row ||
      (row.work_capture_id &&
        (!input.user_id || input.user_id !== payload.user_id || input.tenant_id !== row.tenant_id))
    ) {
      throw new Error('Asset file not found')
    }

    await runWithDatabaseTenantContext(
      { tenantId: payload.tenant_id, userId: payload.user_id },
      () =>
        this.assertChatFileAccess({
          asset_id: payload.asset_id,
          tenant_id: payload.tenant_id,
          user_id: input.user_id,
          actor_tenant_id: input.tenant_id,
        })
    )

    let file = row
    if (payload.variant === THUMBNAIL_VARIANT) {
      if (
        row.asset_status !== 'ready' ||
        row.version_status !== 'ready' ||
        payload.version_number !== row.current_version
      ) {
        throw new Error('Asset file not found')
      }
      const derivative = await runWithDatabaseTenantContext(
        { tenantId: payload.tenant_id, userId: payload.user_id },
        () =>
          this.db
            .selectFrom('asset_derivatives')
            .selectAll()
            .where('asset_version_id', '=', row.asset_version_id)
            .where('variant', '=', THUMBNAIL_VARIANT)
            .where('id', '=', payload.derivative_id!)
            .executeTakeFirst()
      )
      if (!isReadyThumbnailDerivative(derivative)) {
        throw new Error('Asset file not found')
      }
      file = {
        ...row,
        storage_bucket: derivative!.storage_bucket,
        storage_path: derivative!.storage_path,
        filename: `${THUMBNAIL_VARIANT}.webp`,
        mime: 'image/webp',
        size_bytes: derivative!.size_bytes,
      }
    }

    const originalInProgress =
      payload.variant !== THUMBNAIL_VARIANT &&
      ['uploading', 'uploaded', 'processing', 'ingesting'].includes(row.asset_status) &&
      ['uploading', 'uploaded', 'processing'].includes(row.version_status)
    if (!file.storage_bucket || !file.storage_path) {
      if (originalInProgress) throw new AssetFileNotReadyError()
      throw new AssetNotFoundError('Asset file not found')
    }

    const supabase = getSupabaseServiceClient()
    const download = await supabase.storage.from(file.storage_bucket).download(file.storage_path)
    if (download.error || !download.data) {
      const storageFailure = await thumbnailStorageError(download.error, 'download')
      if (storageFailure.failureClass === 'source_missing') {
        if (originalInProgress) throw new AssetFileNotReadyError()
        throw new AssetNotFoundError('Asset file not found')
      }
      throw new Error(download.error?.message || 'Failed to download asset file')
    }
    const bytes = Buffer.from(await download.data.arrayBuffer())
    if (
      payload.variant === THUMBNAIL_VARIANT &&
      (bytes.byteLength !== Number(file.size_bytes) ||
        bytes.byteLength > THUMBNAIL_MAX_OUTPUT_BYTES ||
        bytes.subarray(0, 4).toString() !== 'RIFF' ||
        bytes.subarray(8, 12).toString() !== 'WEBP')
    ) {
      throw new Error('Asset file not found')
    }

    const preview =
      payload.variant === PREVIEW_VARIANT ? await makeImagePreview(bytes, file.mime) : null
    if (preview) {
      return {
        bytes: preview,
        filename: `${PREVIEW_VARIANT}.webp`,
        mime: 'image/webp',
        size_bytes: preview.byteLength,
      }
    }

    return {
      bytes,
      filename: file.filename || payload.filename,
      mime: file.mime || 'application/octet-stream',
      size_bytes: file.size_bytes,
      ...(payload.variant === THUMBNAIL_VARIANT ? { is_thumbnail: true } : {}),
    }
  }

  /**
   * Persist exact, already-redacted JSON wire bytes for one oversized Tool-Broker result.
   *
   * No public asset lifecycle hook runs here: no object_ref, extraction job, audit event, prepared
   * registration, knowledge refresh, tag, folder, or entity link is created. The immutable version
   * marker is the authority; the asset flags are defence in depth for document/model reads.
   */
  async persistInternalToolBrokerResult(
    input: PersistInternalToolBrokerResultInput
  ): Promise<PersistedInternalToolBrokerResult> {
    if (input.principal.kind === 'run' && input.principal.brokerRunId !== input.brokerRunId) {
      throw new Error('Run-owned Tool Broker backing must match the exact broker run.')
    }
    const ownerId =
      input.principal.kind === 'user' ? input.principal.userId : input.principal.brokerRunId
    const lifecycleUserId = input.principal.kind === 'user' ? input.principal.userId : null
    const observedSha256 = createHash('sha256').update(input.bytes).digest('hex')
    if (input.sha256 !== observedSha256) {
      throw new Error('Tool Broker result backing checksum does not match the supplied bytes.')
    }
    if (input.bytes.byteLength <= 0) throw new Error('Tool Broker result backing cannot be empty.')
    if (!Number.isFinite(input.expiresAt.getTime()) || input.expiresAt.getTime() <= Date.now()) {
      throw new Error('Tool Broker result backing requires a future expiry.')
    }

    const assetId = randomUUID()
    const assetVersionId = randomUUID()
    const versionNumber = 1
    const filename = `tool-broker-result-${input.brokerRunId}.json`
    const storagePath = this.buildStoragePath(input.tenantId, assetId, versionNumber, filename)
    const reservation = await this.internalUploadLifecycle.reserve({
      tenantId: input.tenantId,
      userId: lifecycleUserId,
      requestId: input.brokerRunId,
      idempotencyKey: `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}${assetVersionId}`,
      bytes: input.bytes.byteLength,
      drafts: 0,
      resourceClass: 'tool_broker_result_backing',
    })
    const metadata = {
      schema: INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA,
      internal_only: true,
      internal_kind: INTERNAL_TOOL_BROKER_RESULT_KIND,
      broker_run_id: input.brokerRunId,
      principal_kind: input.principal.kind,
      principal_tenant_id: input.tenantId,
      ...(input.principal.kind === 'user'
        ? { principal_user_id: input.principal.userId }
        : { principal_run_id: input.principal.brokerRunId }),
      upload_reservation_id: reservation.id,
      sha256: input.sha256,
      expires_at: input.expiresAt.toISOString(),
      retention_policy: input.retentionPolicy,
    }
    const storage = getSupabaseServiceClient().storage.from(ASSET_BUCKET)
    const now = new Date()
    let pendingRowsCreated = false
    let uploadAttempted = false
    let uploadCompleted = false
    try {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('assets')
          .values({
            id: assetId,
            tenant_id: input.tenantId,
            owner_id: ownerId,
            title: 'Internal Tool Broker result',
            description: null,
            original_filename: filename,
            mime: 'application/json',
            size_bytes: input.bytes.byteLength,
            read_only: true,
            no_ai_usage: true,
            current_version: versionNumber,
            status: 'uploading',
            created_at: now,
            updated_at: now,
          })
          .execute()
        await trx
          .insertInto('asset_versions')
          .values({
            id: assetVersionId,
            asset_id: assetId,
            version_number: versionNumber,
            storage_bucket: ASSET_BUCKET,
            storage_path: storagePath,
            filename,
            mime: 'application/json',
            size_bytes: input.bytes.byteLength,
            checksum: input.sha256,
            metadata,
            status: 'uploading',
            created_by: ownerId,
            created_at: now,
            updated_at: now,
          })
          .execute()
      })
      pendingRowsCreated = true
      await this.internalUploadLifecycle.bindPending({
        reservationId: reservation.id,
        tenantId: input.tenantId,
        assetId,
        assetVersionId,
      })

      uploadAttempted = true
      const upload = await storage.upload(storagePath, input.bytes, {
        contentType: 'application/json',
        upsert: false,
        metadata: {
          internal_only: 'true',
          internal_kind: INTERNAL_TOOL_BROKER_RESULT_KIND,
          tenant_id: input.tenantId,
        },
      })
      if (upload.error) {
        throw new Error(upload.error.message || 'Failed to persist Tool Broker result backing.')
      }
      uploadCompleted = true

      await this.internalUploadLifecycle.settle({
        reservationId: reservation.id,
        tenantId: input.tenantId,
        userId: lifecycleUserId,
        assetId,
        assetVersionId,
        bucket: ASSET_BUCKET,
        path: storagePath,
        observedBytes: input.bytes.byteLength,
        checksum: input.sha256,
        observedMime: 'application/json',
        retentionUntil: input.expiresAt,
      })

      await this.db.transaction().execute(async (trx) => {
        const version = await trx
          .updateTable('asset_versions')
          .set({ status: 'ready', updated_at: new Date() })
          .where('id', '=', assetVersionId)
          .where('asset_id', '=', assetId)
          .where('status', '=', 'uploading')
          .where('deleted_at', 'is', null)
          .returning('id')
          .executeTakeFirst()
        if (!version) throw new Error('Tool Broker result pending version was revoked.')
        const asset = await trx
          .updateTable('assets')
          .set({ status: 'ready', updated_at: new Date() })
          .where('id', '=', assetId)
          .where('tenant_id', '=', input.tenantId)
          .where('status', '=', 'uploading')
          .where('deleted_at', 'is', null)
          .returning('id')
          .executeTakeFirst()
        if (!asset) throw new Error('Tool Broker result pending asset was revoked.')
      })
    } catch (error) {
      if (!uploadCompleted) {
        await this.internalUploadLifecycle
          .release({
            reservationId: reservation.id,
            tenantId: input.tenantId,
            reasonCode: 'internal_tool_broker_upload_failed',
          })
          .catch(() => undefined)
      }
      if (pendingRowsCreated) {
        // A rejected/throwing provider request is not a terminal acknowledgement: the remote write
        // may materialize after a network timeout. Treat every attempted upload as possibly written
        // and retain the durable late-cleanup marker until a successful provider response gives the
        // live uploader enough information to remove the path and acknowledge terminal cleanup.
        const uncertainUploadOutcome = uploadAttempted && !uploadCompleted
        const revoked = await this.revokeInternalToolBrokerResult({
          tenantId: input.tenantId,
          assetVersionId,
          storageWriteObserved: uploadAttempted,
          preserveLateCleanupMarker: uncertainUploadOutcome,
          uploadTerminalAcknowledged: uploadCompleted,
        }).catch(() => false)
        // Reservation expiry can delete the pending row while a slow storage upload is still in
        // flight. If that late upload then completes, the ordinary revoke sees the deleted row.
        // Persist retry ownership before touching storage, then remove the owned path directly.
        // A process/storage failure can therefore never lose the late object outside DB inventory.
        if (uploadAttempted && !revoked) {
          const cleanupMarkedAt = new Date()
          const nextCleanupAt = uncertainUploadOutcome
            ? new Date(cleanupMarkedAt.getTime() + TOOL_BROKER_RESULT_ORPHAN_GRACE_MS)
            : cleanupMarkedAt
          const cleanupMarker = await this.db
            .updateTable('asset_versions')
            .set({
              metadata: sql`jsonb_set(
                jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{late_storage_cleanup_pending}',
                  'true'::jsonb,
                  true
                ),
                '{late_storage_cleanup_after}',
                to_jsonb(${nextCleanupAt.toISOString()}::text),
                true
              )`,
              updated_at: cleanupMarkedAt,
            })
            .where('id', '=', assetVersionId)
            .where('asset_id', '=', assetId)
            .returning('id')
            .executeTakeFirst()
          if (!cleanupMarker) {
            throw new Error('Late Tool Broker storage cleanup could not be recorded.', {
              cause: error,
            })
          }
          const lateRemoval = await storage.remove([storagePath]).catch(() => ({
            data: null,
            error: { message: 'storage removal threw' },
          }))
          if (lateRemoval.error) {
            const failedAt = new Date()
            await this.db
              .updateTable('asset_versions')
              .set({
                metadata: sql`jsonb_set(
                  metadata,
                  '{cleanup_last_failed_at}',
                  to_jsonb(${failedAt.toISOString()}::text),
                  true
                )`,
                updated_at: failedAt,
              })
              .where('id', '=', assetVersionId)
              .where('asset_id', '=', assetId)
              .execute()
          } else if (uploadCompleted) {
            // Clearing is best-effort: leaving the durable marker behind only causes an
            // idempotent scheduled remove, while clearing it before remove would lose retryability.
            await this.db
              .updateTable('asset_versions')
              .set({
                metadata: sql`metadata - 'late_storage_cleanup_pending' - 'late_storage_cleanup_after'`,
                updated_at: new Date(),
              })
              .where('id', '=', assetVersionId)
              .where('asset_id', '=', assetId)
              .execute()
              .catch(() => undefined)
          }
        }
      }
      throw error
    }

    return {
      assetId,
      assetVersionId,
      sha256: input.sha256,
      sizeBytes: input.bytes.byteLength,
      expiresAt: input.expiresAt,
      retentionPolicy: input.retentionPolicy,
    }
  }

  /**
   * Side-effect-free immutable-version resolver. Every marker and revocation predicate is checked
   * at read time. Expired, deleted, malformed, moved, or checksum-mismatched content fails closed.
   */
  async readInternalToolBrokerResult(
    input: ReadInternalToolBrokerResultInput
  ): Promise<InternalToolBrokerResultRead | null> {
    const tenantContext = getDatabaseTenantContext()
    if (tenantContext?.tenantId !== input.tenantId) return null
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select([
        'a.owner_id',
        'av.storage_bucket',
        'av.storage_path',
        'av.checksum',
        'av.size_bytes',
        'av.metadata',
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.read_only', '=', true)
      .where('a.no_ai_usage', '=', true)
      .where('a.status', '=', 'ready')
      .where('a.deleted_at', 'is', null)
      .where('av.id', '=', input.assetVersionId)
      .where('av.status', '=', 'ready')
      .where('av.deleted_at', 'is', null)
      .where(sql<boolean>`av.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}`)
      .where(sql<boolean>`av.metadata ->> 'internal_kind' = ${INTERNAL_TOOL_BROKER_RESULT_KIND}`)
      .where(sql<boolean>`av.metadata ->> 'internal_only' = 'true'`)
      .executeTakeFirst()
    if (!row) return null

    const metadata = (row.metadata ?? {}) as Record<string, unknown>
    const brokerRunId = typeof metadata.broker_run_id === 'string' ? metadata.broker_run_id : null
    const principal = brokerRunId
      ? resolveInternalToolBrokerResultPrincipal({
          tenantId: input.tenantId,
          brokerRunId,
          ownerId: row.owner_id,
          metadata,
        })
      : null
    const metadataSha = typeof metadata.sha256 === 'string' ? metadata.sha256 : null
    const expiresAt =
      typeof metadata.expires_at === 'string' ? new Date(metadata.expires_at) : new Date(Number.NaN)
    if (
      !brokerRunId ||
      !internalToolBrokerResultPrincipalMatches(principal, input.expectedPrincipal) ||
      !metadataSha ||
      metadata.retention_policy !== TOOL_BROKER_RESULT_RETENTION_POLICY ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= (input.now ?? new Date()).getTime() ||
      row.checksum !== metadataSha ||
      (input.expectedBrokerRunId !== undefined && input.expectedBrokerRunId !== brokerRunId) ||
      (input.expectedSha256 !== undefined && input.expectedSha256 !== metadataSha)
    ) {
      return null
    }

    const download = await getSupabaseServiceClient()
      .storage.from(row.storage_bucket)
      .download(row.storage_path)
    if (download.error || !download.data) return null
    const bytes = Buffer.from(await download.data.arrayBuffer())
    if (
      bytes.byteLength !== Number(row.size_bytes) ||
      createHash('sha256').update(bytes).digest('hex') !== metadataSha
    ) {
      return null
    }
    return { bytes, sha256: metadataSha, expiresAt }
  }

  /** Remove one backing that did not become durably referenced by its Broker run. */
  async revokeInternalToolBrokerResult(input: {
    tenantId: string
    assetVersionId: string
    now?: Date
    allowReferencedIfExpired?: boolean
    storageWriteObserved?: boolean
    preserveLateCleanupMarker?: boolean
    uploadTerminalAcknowledged?: boolean
  }): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('assets as a')
        .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
        .select([
          'a.id as asset_id',
          'a.owner_id',
          'av.storage_bucket',
          'av.storage_path',
          'av.size_bytes',
          'av.checksum',
          'av.mime',
          'av.metadata',
          'av.status as version_status',
        ])
        .where('a.tenant_id', '=', input.tenantId)
        .where('av.id', '=', input.assetVersionId)
        .where((eb) =>
          eb.or([
            eb('av.deleted_at', 'is', null),
            sql<boolean>`av.metadata ->> 'late_storage_cleanup_pending' = 'true'`,
          ])
        )
        .where(sql<boolean>`av.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}`)
        .where(sql<boolean>`av.metadata ->> 'internal_kind' = ${INTERNAL_TOOL_BROKER_RESULT_KIND}`)
        .where(sql<boolean>`av.metadata ->> 'internal_only' = 'true'`)
        .forUpdate()
        .executeTakeFirst()
      if (!row) return false

      const metadata = (row.metadata ?? {}) as Record<string, unknown>
      const brokerRunId = typeof metadata.broker_run_id === 'string' ? metadata.broker_run_id : null
      const principal = brokerRunId
        ? resolveInternalToolBrokerResultPrincipal({
            tenantId: input.tenantId,
            brokerRunId,
            ownerId: row.owner_id,
            metadata,
          })
        : null
      const metadataExpiry =
        typeof metadata.expires_at === 'string' ? new Date(metadata.expires_at) : null
      const observedAt = input.now ?? new Date()
      const expiredOrInvalid =
        !metadataExpiry ||
        !Number.isFinite(metadataExpiry.getTime()) ||
        metadataExpiry.getTime() <= observedAt.getTime()

      // Publication locks this same immutable version before it writes the run reference. The
      // fresh reference check under the row lock therefore serializes both outcomes: a published
      // result is retained, while a version already revoked can never become newly referenced.
      const referenced = await trx
        .selectFrom('tool_broker_run')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where(sql<boolean>`result_backing_asset_version_id = ${input.assetVersionId}`)
        .limit(1)
        .executeTakeFirst()
      if (referenced && !(input.allowReferencedIfExpired && expiredOrInvalid)) return false

      const reservationId =
        typeof metadata.upload_reservation_id === 'string' ? metadata.upload_reservation_id : null
      const checksum = typeof row.checksum === 'string' ? row.checksum : null
      const sizeBytes = Number(row.size_bytes)
      if (!reservationId || !checksum || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
        throw new Error('Tool Broker result backing lifecycle metadata is invalid.')
      }
      // Invalid expiry is itself retention-invalid and eligible for deletion. The lifecycle row
      // still needs a finite timestamp, so use the observation instant rather than preserving a
      // malformed value.
      const retentionUntil =
        metadataExpiry && Number.isFinite(metadataExpiry.getTime()) ? metadataExpiry : observedAt

      const removal = await getSupabaseServiceClient()
        .storage.from(row.storage_bucket)
        .remove([row.storage_path])
      if (removal.error) {
        throw new Error('Tool Broker result backing storage removal failed.')
      }

      const now = new Date()
      const quotaReconciled =
        await this.internalUploadLifecycle.finalizeExclusiveInternalReclaimInTransaction(trx, {
          reservationId,
          tenantId: input.tenantId,
          userId: principal?.kind === 'user' ? principal.userId : null,
          assetId: row.asset_id,
          assetVersionId: input.assetVersionId,
          bucket: row.storage_bucket,
          path: row.storage_path,
          observedBytes: sizeBytes,
          checksum,
          observedMime: row.mime,
          retentionUntil,
          reasonCode: 'internal_tool_broker_retention_reclaimed',
          storageWriteObserved: input.storageWriteObserved ?? true,
        })
      if (!quotaReconciled) {
        throw new Error('Tool Broker result backing quota lifecycle could not be reconciled.')
      }
      const preserveLateCleanupMarker =
        input.preserveLateCleanupMarker === true ||
        (row.version_status === 'uploading' && input.uploadTerminalAcknowledged !== true)
      await trx
        .updateTable('asset_versions')
        .set({
          status: 'deleted',
          // The first deletion time is the immutable tombstone age. Scheduled late-write removal
          // retries may revisit this row hourly; refreshing deleted_at would make a crash-orphaned
          // marker appear perpetually young and defeat the >7-day retention alert.
          deleted_at: sql<Date>`COALESCE(deleted_at, ${now})`,
          metadata: preserveLateCleanupMarker
            ? sql`jsonb_set(
                jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{late_storage_cleanup_pending}',
                  'true'::jsonb,
                  true
                ),
                '{late_storage_cleanup_after}',
                to_jsonb(${new Date(now.getTime() + TOOL_BROKER_RESULT_ORPHAN_GRACE_MS).toISOString()}::text),
                true
              )`
            : sql`metadata - 'late_storage_cleanup_pending' - 'late_storage_cleanup_after'`,
          updated_at: now,
        })
        .where('id', '=', input.assetVersionId)
        .execute()
      await trx
        .updateTable('assets')
        .set({ status: 'deleted', deleted_at: now, updated_at: now })
        .where('id', '=', row.asset_id)
        .where('tenant_id', '=', input.tenantId)
        .where('deleted_at', 'is', null)
        .execute()
      return true
    })
  }

  /** Lock and validate one ready/quota-settled backing inside the run-publication transaction. */
  async lockInternalToolBrokerResultForPublish(input: {
    executor: Kysely<Database> | Transaction<Database>
    tenantId: string
    assetVersionId: string
    expectedBrokerRunId: string
    expectedSha256: string
    expectedPrincipal: InternalToolBrokerResultPrincipal
    now?: Date
  }): Promise<boolean> {
    // Kysely transactions implement the same query surface; using the common Kysely view avoids
    // the library's union-builder inference collapsing to `never` on the second query.
    const executor = input.executor as Kysely<any>
    const row = await executor
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select(['a.id as asset_id', 'a.owner_id', 'av.metadata', 'av.checksum'])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.status', '=', 'ready')
      .where('a.deleted_at', 'is', null)
      .where('av.id', '=', input.assetVersionId)
      .where('av.status', '=', 'ready')
      .where('av.deleted_at', 'is', null)
      .where(sql<boolean>`av.metadata ->> 'late_storage_cleanup_pending' IS DISTINCT FROM 'true'`)
      .where(sql<boolean>`av.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}`)
      .where(sql<boolean>`av.metadata ->> 'internal_kind' = ${INTERNAL_TOOL_BROKER_RESULT_KIND}`)
      .where(sql<boolean>`av.metadata ->> 'internal_only' = 'true'`)
      .forUpdate()
      .executeTakeFirst()
    if (!row) return false
    const metadata = (row.metadata ?? {}) as Record<string, unknown>
    const reservationId =
      typeof metadata.upload_reservation_id === 'string' ? metadata.upload_reservation_id : null
    const principal = resolveInternalToolBrokerResultPrincipal({
      tenantId: input.tenantId,
      brokerRunId: input.expectedBrokerRunId,
      ownerId: row.owner_id,
      metadata,
    })
    const expiresAt =
      typeof metadata.expires_at === 'string' ? new Date(metadata.expires_at) : new Date(Number.NaN)
    if (
      !reservationId ||
      !internalToolBrokerResultPrincipalMatches(principal, input.expectedPrincipal) ||
      metadata.broker_run_id !== input.expectedBrokerRunId ||
      metadata.sha256 !== input.expectedSha256 ||
      row.checksum !== input.expectedSha256 ||
      metadata.retention_policy !== TOOL_BROKER_RESULT_RETENTION_POLICY ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= (input.now ?? new Date()).getTime()
    ) {
      return false
    }
    const reservation = await executor
      .selectFrom('upload_limit_reservation')
      .select('id')
      .where('id', '=', reservationId)
      .where('tenant_id', '=', input.tenantId)
      .where('asset_id', '=', row.asset_id)
      .where('asset_version_id', '=', input.assetVersionId)
      .where('state', '=', 'settled')
      .where('idempotency_key', 'like', `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`)
      .executeTakeFirst()
    return Boolean(reservation)
  }

  /** One tenant/RLS-scoped key projection, shared by cleanup and its Heartbeat probe. */
  private internalToolBrokerCleanupCandidates(input: { tenantId: string; now: Date; limit: number }) {
    const orphanCutoff = new Date(input.now.getTime() - TOOL_BROKER_RESULT_ORPHAN_GRACE_MS)
    const referenced = sql<boolean>`backing_ref.asset_version_id IS NOT NULL`
    const query = this.db
      .with(cte => cte('broker_backing_refs').materialized(), db => db
        .selectFrom('tool_broker_run as broker_run')
        .select(sql<string>`broker_run.result_backing_asset_version_id`.as('asset_version_id'))
        .where('broker_run.tenant_id', '=', input.tenantId)
        .where(sql<boolean>`broker_run.result_backing_asset_version_id IS NOT NULL`)
        .distinct())
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      // DISTINCT keeps one asset row even if several visible runs reference its backing.
      // Text equality preserves the former EXISTS semantics, including malformed/null keys.
      // The generated key equals the former JSON extraction; its index avoids decoding every
      // historical result under RLS. NULL keys never match the version id and are excluded.
      .leftJoin('broker_backing_refs as backing_ref', join =>
        join.on('backing_ref.asset_version_id', '=', sql<string>`av.id::text`))
      .where('a.tenant_id', '=', input.tenantId)
      .where(eb => eb.or([
        eb('av.deleted_at', 'is', null),
        sql<boolean>`av.metadata ->> 'late_storage_cleanup_pending' = 'true'`,
      ]))
      .where(sql<boolean>`av.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}`)
      .where(sql<boolean>`av.metadata ->> 'internal_kind' = ${INTERNAL_TOOL_BROKER_RESULT_KIND}`)
      .where(sql<boolean>`av.metadata ->> 'internal_only' = 'true'`)
      // Select eligible rows before LIMIT so active backings cannot starve expiry/orphans.
      .where(internalToolBrokerResultCleanupEligibility({ now: input.now, orphanCutoff, referenced }))
      // Preserve the existing retry order and policy; only the reference lookup changes.
      .orderBy(sql<string>`COALESCE(av.metadata ->> 'cleanup_last_failed_at', '')`, 'asc')
      .orderBy('av.created_at', 'asc')
      .limit(input.limit)
    return { query, referenced }
  }

  /**
   * Bounded retention/orphan sweep. Referenced versions expire at their policy timestamp;
   * unreferenced versions are removable only after the in-flight transition grace period. The
   * canonical revoke operation keeps uploading versions discoverable until uploader acknowledgement.
   */
  async cleanupInternalToolBrokerResults(input: {
    tenantId: string
    now?: Date
    limit?: number
  }): Promise<InternalToolBrokerCleanupResult> {
    const now = input.now ?? new Date()
    const limit = Math.max(1, Math.min(input.limit ?? 25, 100))
    const { query, referenced } = this.internalToolBrokerCleanupCandidates({ ...input, now, limit })
    const rows = await query.select([
      'a.tenant_id', 'av.id as asset_version_id', 'av.metadata', 'av.created_at', referenced.as('referenced'),
    ]).execute()

    let removed = 0
    let failed = 0
    for (const row of rows) {
      const metadata = (row.metadata ?? {}) as Record<string, unknown>
      const expiresAt =
        typeof metadata.expires_at === 'string'
          ? new Date(metadata.expires_at).getTime()
          : Number.NaN
      const expired = !Number.isFinite(expiresAt) || expiresAt <= now.getTime()
      const lateStorageCleanupAfter =
        typeof metadata.late_storage_cleanup_after === 'string'
          ? new Date(metadata.late_storage_cleanup_after).getTime()
          : Number.NaN
      const hasLateStorageCleanupMarker = metadata.late_storage_cleanup_pending === true
      const lateStorageCleanupPending =
        hasLateStorageCleanupMarker &&
        (!Number.isFinite(lateStorageCleanupAfter) || lateStorageCleanupAfter <= now.getTime())
      const orphaned =
        row.referenced !== true &&
        row.created_at.getTime() <= now.getTime() - TOOL_BROKER_RESULT_ORPHAN_GRACE_MS
      // A late-upload marker owns cleanup until the uploader acknowledges terminal completion.
      // Normal expiry/orphan rules must never clear it early; a crashed uploader leaves a durable
      // hourly storage tombstone so an arbitrarily delayed provider write is removed next tick.
      if (hasLateStorageCleanupMarker && !lateStorageCleanupPending) continue
      if (!hasLateStorageCleanupMarker && !expired && !orphaned) continue
      try {
        const didRemove = await this.revokeInternalToolBrokerResult({
          tenantId: input.tenantId,
          assetVersionId: row.asset_version_id,
          now,
          allowReferencedIfExpired: expired,
          preserveLateCleanupMarker: hasLateStorageCleanupMarker,
        })
        if (didRemove) removed += 1
      } catch {
        failed += 1
        await this.db
          .updateTable('asset_versions')
          .set({
            metadata: sql`jsonb_set(
              jsonb_set(
                jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{cleanup_last_failed_at}',
                  to_jsonb(${now.toISOString()}::text),
                  true
                ),
                '{cleanup_failure_count}',
                to_jsonb(COALESCE((metadata ->> 'cleanup_failure_count')::int, 0) + 1),
                true
              ),
              '{cleanup_last_error_code}',
              to_jsonb('STORAGE_OR_LIFECYCLE_REMOVE_FAILED'::text),
              true
            )`,
            updated_at: now,
          })
          .where('id', '=', row.asset_version_id)
          .where((eb) =>
            eb.or([
              eb('deleted_at', 'is', null),
              sql<boolean>`metadata ->> 'late_storage_cleanup_pending' = 'true'`,
            ])
          )
          .execute()
          .catch(() => undefined)
      }
    }
    return { inspected: rows.length, removed, failed }
  }

  /** Tenant-scoped Heartbeat probe for expired, orphaned, or late-write backing cleanup. */
  async findInternalToolBrokerResultCleanupBatchForTenant(input: {
    tenantId: string
    now?: Date
    limit?: number
  }): Promise<InternalToolBrokerCleanupBatch | null> {
    const now = input.now ?? new Date()
    const limit = Math.max(1, Math.min(input.limit ?? 25, 100))
    const { query } = this.internalToolBrokerCleanupCandidates({ ...input, now, limit })
    const rows = await query.select('av.id').execute()
    return rows.length > 0 ? { tenantId: input.tenantId, candidateCount: rows.length } : null
  }

  /** Count durable late-write cleanup markers older than a caller-owned alert threshold. */
  async countAgedInternalToolBrokerLateCleanupTombstonesForTenant(input: {
    tenantId: string
    olderThan: Date
  }): Promise<number> {
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('a.tenant_id', '=', input.tenantId)
      .where('av.deleted_at', 'is not', null)
      .where('av.deleted_at', '<', input.olderThan)
      .where(sql<boolean>`av.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}`)
      .where(sql<boolean>`av.metadata ->> 'internal_kind' = ${INTERNAL_TOOL_BROKER_RESULT_KIND}`)
      .where(sql<boolean>`av.metadata ->> 'internal_only' = 'true'`)
      .where(sql<boolean>`av.metadata ->> 'late_storage_cleanup_pending' = 'true'`)
      .executeTakeFirst()
    const count = Number(row?.count ?? 0)
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error('Tool Broker late-cleanup tombstone count is invalid.')
    }
    return count
  }

  /**
   * Resolve one authorized image for a model call without changing the DAM or mail source.
   * Stored bytes are preferred; only a still-pending owner-mailbox attachment may fall back to
   * its exact provider source, and that path only downloads bytes into memory.
   */
  async readImageForModel(input: {
    /** 'reading' when the person's question opens the picture; the background memory pass leaves it out. */
    use?: 'reading'
    tenantId: string
    userId: string
    assetId: string
    assetVersionId?: string | null
  }): Promise<{
    bytes: Buffer
    mime: ModelImageMime
    assetId: string
    assetVersionId: string
    filename: string
    imageTransform?: {
      source: { width: number; height: number; bytes: number }
      sent: { width: number; height: number; bytes: number }
      format: 'image/webp'
    }
  } | null> {
    try {
      const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: input.use ?? 'processing',
        tenantId: input.tenantId,
        userId: input.userId,
      })
      const ownerUserId = mailboxAccess.mailboxOwnerUserId
      if (!ownerUserId) return null

      const asset = await this.lookupImageAsset({
        ...input,
        mailboxAccess,
        aiCaller: true,
        modelInput: true,
      })
      if (!asset || !hasPotentialModelImageMime(asset.version_mime || asset.asset_mime)) return null
      const image = await this.readImageAssetBytes({
        tenantId: input.tenantId,
        asset,
        modelMailboxOwner: ownerUserId,
      })
      if (!image) return null
      const sourceImage = await inspectModelImage(image.bytes, image.mime)
      if (!sourceImage) return null
      const prepared = await prepareModelImageView(image.bytes, sourceImage)
      if (!prepared) return null
      return {
        ...prepared,
        assetId: asset.asset_id,
        assetVersionId: asset.asset_version_id,
        filename: image.filename,
      }
    } catch (error) {
      console.warn('[AssetService] Failed to read image for model', {
        failure_class: safeImageReadFailureClass(error),
      })
      return null
    }
  }

  private async lookupImageAsset(
    input: {
      tenantId: string
      userId: string
      assetId: string
      assetVersionId?: string | null
      mailboxAccess: PreparedObjectMailboxAccess
      aiCaller: boolean
      modelInput?: boolean
    },
    db = this.db
  ): Promise<ImageAssetVersion | null | undefined> {
    const { mailboxAccess } = input
    const hasRequestedVersionId =
      input.assetVersionId !== undefined && input.assetVersionId !== null
    const requestedVersionId = hasRequestedVersionId ? input.assetVersionId!.trim() : null
    if (hasRequestedVersionId && !requestedVersionId) return null
    return db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select([
        'a.id as asset_id',
        'a.status as asset_status',
        'a.mime as asset_mime',
        'a.original_filename',
        'av.id as asset_version_id',
        'av.status as asset_version_status',
        'av.mime as version_mime',
        'av.filename as version_filename',
        'av.size_bytes as version_size_bytes',
        mailAttachmentAssetFlag('a.id', input.tenantId).as('is_mail_attachment'),
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.id', '=', input.assetId)
      .where('a.deleted_at', 'is', null)
      .where('a.status', '!=', 'deleted')
      .$if(input.modelInput === true, (query) => query.where('a.no_ai_usage', '=', false))
      .$if(input.modelInput !== true, (query) => query.select('a.no_ai_usage'))
      .$if(input.aiCaller, (query) =>
        query.where(
          sql<boolean>`(a.work_capture_id IS NULL OR (a.owner_id = ${input.userId}::uuid AND a.processing_authorized_at IS NOT NULL))`
        )
      )
      .where('av.deleted_at', 'is', null)
      .where('av.status', '!=', 'deleted')
      .$call(this.scopeAssetLookup('a', mailboxAccess))
      .$if(hasRequestedVersionId, (query) =>
        query.where('av.id', '=', requestedVersionId as string)
      )
      .$if(!hasRequestedVersionId, (query) =>
        query.whereRef('av.version_number', '=', 'a.current_version')
      )
      .executeTakeFirst()
  }

  private async readImageAssetBytes(input: {
    tenantId: string
    asset: ImageAssetVersion
    modelMailboxOwner?: string
    readProviderImage?: () => Promise<AttachmentBytesResult | null>
  }): Promise<{ bytes: Buffer; mime: string | null; filename: string } | null> {
    const { asset } = input
    const modelInput = input.modelMailboxOwner !== undefined
    const declaredSize = asset.version_size_bytes === null ? null : Number(asset.version_size_bytes)
    if (
      modelInput &&
      declaredSize !== null &&
      (!Number.isSafeInteger(declaredSize) ||
        declaredSize <= 0 ||
        declaredSize > MODEL_IMAGE_MAX_INPUT_BYTES)
    )
      return null

    const persisted = await withIdleDatabaseConnectionsReleased(
      () =>
        this.readPersistedVersion({
          tenantId: input.tenantId,
          assetVersionId: asset.asset_version_id,
          maxBytes: modelInput ? MODEL_IMAGE_MAX_INPUT_BYTES : undefined,
          expectedBytes: declaredSize,
          ...(modelInput ? { withFailedDerivatives: true } : {}),
        }),
      'turn.images.authorize'
    )
    if (persisted) {
      return {
        bytes: persisted.bytes,
        mime: asset.version_mime || asset.asset_mime,
        filename: asset.version_filename || asset.original_filename,
      }
    }

    if (!asset.is_mail_attachment) return null
    if (input.modelMailboxOwner !== undefined) {
      if (
        !['uploading', 'uploaded'].includes(asset.asset_version_status) ||
        !['ingesting', 'uploading', 'uploaded'].includes(asset.asset_status)
      )
        return null
      return this.readModelImageAttachment(input.tenantId, input.modelMailboxOwner, asset)
    }

    // The contact picker can also select inline attachments and mail in granted mailboxes.
    // Recheck the exact authorized provider source when the version has no stored bytes.
    const fetched = await input.readProviderImage?.()
    if (!fetched) return null
    return {
      bytes: fetched.bytes,
      mime: fetched.mime || asset.version_mime || asset.asset_mime,
      filename: asset.version_filename || fetched.filename || asset.original_filename,
    }
  }

  private async readModelImageAttachment(
    tenantId: string,
    ownerUserId: string,
    asset: ImageAssetVersion
  ) {
    const source = await this.db
      .selectFrom('email_attachment as ea')
      .innerJoin('email_attachment_source as eas', (join) =>
        join
          .on(
            'eas.email_attachment_id',
            '=',
            sql<string>`COALESCE(ea.superseded_by_attachment_id, ea.id)`
          )
          .onRef('eas.tenant_id', '=', 'ea.tenant_id')
          .onRef('eas.user_id', '=', 'ea.user_id')
          .onRef('eas.source_provider', '=', 'ea.source_provider')
          .onRef('eas.source_account_id', '=', 'ea.source_account_id')
      )
      .innerJoin('email_message as em', (join) =>
        join
          .onRef('em.id', '=', 'ea.email_message_id')
          .onRef('em.tenant_id', '=', 'ea.tenant_id')
          .onRef('em.user_id', '=', 'ea.user_id')
          .onRef('em.source_provider', '=', 'eas.source_provider')
          .onRef('em.source_account_id', '=', 'eas.source_account_id')
          .onRef('em.provider_message_id', '=', 'eas.provider_message_id')
      )
      .innerJoin('integration_account as ia', (join) =>
        join
          .onRef('ia.id', '=', 'eas.source_account_id')
          .onRef('ia.tenant_id', '=', 'eas.tenant_id')
          .onRef('ia.user_id', '=', 'eas.user_id')
          .on(sql<boolean>`ia.provider = eas.source_provider::text`)
      )
      .select([
        'ea.id as email_attachment_id',
        'ea.filename',
        'ea.mime_type',
        'ea.size_bytes',
        'eas.source_provider',
        'eas.source_account_id',
        'eas.provider_message_id',
        'eas.provider_attachment_id',
      ])
      .where('ea.tenant_id', '=', tenantId)
      .where('ea.asset_id', '=', asset.asset_id)
      .where('ea.asset_version_id', '=', asset.asset_version_id)
      .where('ea.user_id', '=', ownerUserId)
      .where('ea.deleted_at', 'is', null)
      .where('ea.is_inline', '=', false)
      .where('ea.dam_ingest_status', 'in', ['pending', 'ingesting'])
      .where('eas.tenant_id', '=', tenantId)
      .where('eas.user_id', '=', ownerUserId)
      .where('ia.tenant_id', '=', tenantId)
      .where('ia.user_id', '=', ownerUserId)
      .where('ia.status', '=', 'active')
      .where('eas.source_provider', 'in', ['google', 'microsoft', 'imap'])
      .executeTakeFirst()

    if (!source) return null
    const attachmentSize = source.size_bytes === null ? null : Number(source.size_bytes)
    if (
      attachmentSize !== null &&
      (!Number.isSafeInteger(attachmentSize) ||
        attachmentSize <= 0 ||
        attachmentSize > MODEL_IMAGE_MAX_INPUT_BYTES)
    ) {
      return null
    }

    const fetched = await withIdleDatabaseConnectionsReleased(
      () =>
        this.fetchAttachmentBytes(
          tenantId,
          {
            email_attachment_id: source.email_attachment_id,
            source_provider: source.source_provider,
            source_account_id: source.source_account_id,
            provider_message_id: source.provider_message_id,
            provider_attachment_id: source.provider_attachment_id,
          },
          source.mime_type || asset.version_mime || asset.asset_mime,
          MODEL_IMAGE_MAX_INPUT_BYTES
        ),
      'turn.images.authorize'
    )
    if (
      fetched.bytes.byteLength <= 0 ||
      fetched.bytes.byteLength > MODEL_IMAGE_MAX_INPUT_BYTES ||
      (attachmentSize !== null && fetched.bytes.byteLength !== attachmentSize)
    )
      return null
    return {
      bytes: fetched.bytes,
      mime: fetched.mime || source.mime_type || asset.version_mime || asset.asset_mime,
      filename: asset.version_filename || source.filename || asset.original_filename,
    }
  }

  async readImageBytesForPrincipal(input: {
    tenantId: string
    userId: string
    assetId: string
    aiCaller: boolean
    beforeMailRead?: () => Promise<void>
    preferredEmailAttachmentId?: string
  }): Promise<{ bytes: Buffer; filename: string; mail: ImageAttachmentMail | null } | null> {
    const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { ...input, use: 'reading' })
    const asset = await this.lookupImageAsset({ ...input, mailboxAccess })
    if (!asset) return null
    if (
      !normalizeMime(asset.version_mime ?? '').startsWith('image/') &&
      !normalizeMime(asset.asset_mime ?? '').startsWith('image/')
    )
      return null

    const mail = asset.is_mail_attachment
      ? await this.findImageAssetMail(input.tenantId, asset.asset_id, mailboxAccess, this.db, {
          preferredEmailAttachmentId: input.preferredEmailAttachmentId,
        })
      : null
    if ((asset.is_mail_attachment || input.preferredEmailAttachmentId) && !mail) return null
    if (input.aiCaller && (asset.no_ai_usage !== false || mail?.no_ai_usage)) {
      throw new OperationError('This image is excluded from AI use.', 'POLICY_DENIED', 403)
    }
    if (mail) await input.beforeMailRead?.()

    const readProviderImage = mail?.email_attachment_id
      ? () =>
          this.readAuthorizedImageAttachment({
            tenantId: input.tenantId,
            emailAttachmentId: mail.email_attachment_id!,
            assetVersionId: asset.asset_version_id,
            mailboxAccess,
            aiCaller: input.aiCaller,
          })
      : undefined
    const image = await this.readImageAssetBytes({
      tenantId: input.tenantId,
      asset,
      readProviderImage,
    })
    if (!image) return null
    return {
      bytes: image.bytes,
      filename: mail?.filename || image.filename,
      mail: mail
        ? {
            email_attachment_id: mail.email_attachment_id,
            email_message_id: mail.email_message_id,
            filename: mail.filename,
            sent_at: mail.sent_at,
            subject: mail.subject,
          }
        : null,
    }
  }

  /** Read recorded image provenance under the same DAM and mailbox rights as the image picker. */
  async readImageProvenanceForPrincipal(
    input: {
      tenantId: string
      userId: string
      source: 'mail' | 'dam'
      assetId: unknown
      mailMessageId: unknown
      mailAttachmentId: unknown
    },
    db = this.db
  ): Promise<{ file: string | null; sentAt: Date | null } | null> {
    const { tenantId, userId, source } = input
    const assetId = typeof input.assetId === 'string' && isUuid(input.assetId) ? input.assetId : null
    const messageId = typeof input.mailMessageId === 'string' && isUuid(input.mailMessageId)
      ? input.mailMessageId
      : null
    if (source === 'mail' ? !messageId : !assetId) return null

    const mailboxAccess = await resolvePreparedObjectMailboxAccess(db, { ...input, use: 'reading' })
    const asset = assetId
      ? await this.lookupImageAsset({ tenantId, userId, assetId, mailboxAccess, aiCaller: false }, db)
      : null
    const assetFilename = asset?.version_filename || asset?.original_filename || null
    if (source === 'dam') return { file: assetFilename, sentAt: null }

    const attachmentId = typeof input.mailAttachmentId === 'string' && isUuid(input.mailAttachmentId)
      ? input.mailAttachmentId
      : null
    const mail = await db
      .selectFrom('email_message as em')
      .leftJoin('email_attachment as ea', (join) =>
        join
          .on(sql<boolean>`ea.id = ${attachmentId}::uuid`)
          .onRef('ea.email_message_id', '=', 'em.id')
          .onRef('ea.tenant_id', '=', 'em.tenant_id')
          .onRef('ea.user_id', '=', 'em.user_id')
          .onRef('ea.source_account_id', '=', 'em.source_account_id')
          .onRef('ea.source_provider', '=', 'em.source_provider')
          .on('ea.deleted_at', 'is', null)
      )
      .select(['em.sent_at', 'ea.filename'])
      .where(sql<boolean>`em.id = ${messageId}::uuid`)
      .where(readableImageAttachmentMail('em', mailboxAccess))
      .executeTakeFirst()
    if (!mail) return null

    // The first avatar writer recorded the asset and message before recording the attachment ID.
    const earlierSource = !attachmentId && asset?.is_mail_attachment && messageId
      ? await this.findImageAssetMail(tenantId, asset.asset_id, mailboxAccess, db, { messageId })
      : null
    return {
      file: mail.filename || earlierSource?.filename || assetFilename,
      sentAt: mail.sent_at,
    }
  }

  private async findImageAssetMail(
    tenantId: string,
    assetId: string,
    mailboxAccess: PreparedObjectMailboxAccess,
    db: Kysely<Database>,
    { messageId, preferredEmailAttachmentId }: { messageId?: string; preferredEmailAttachmentId?: string }
  ) {
    // DAM provenance can outlive an attachment row or be recorded only in asset_sources.
    const result = await sql<ImageAttachmentMail & { no_ai_usage: boolean }>`
      WITH mail_sources AS (
        SELECT ea.email_message_id, ea.id AS email_attachment_id, ea.filename
        FROM public.email_attachment AS ea
        WHERE ea.tenant_id = ${tenantId}::uuid AND ea.asset_id = ${assetId}::uuid
          AND ea.deleted_at IS NULL
        UNION
        SELECT src.source_parent_id, NULL, NULL
        FROM public.asset_sources AS src
        WHERE src.asset_id = ${assetId}::uuid AND src.source_parent_type = 'email_message'
        UNION
        SELECT ea.email_message_id, ea.id, ea.filename
        FROM public.asset_sources AS src
        JOIN public.email_attachment AS ea ON ea.id = src.source_parent_id
        WHERE src.asset_id = ${assetId}::uuid AND src.source_parent_type = 'email_attachment'
          AND ea.tenant_id = ${tenantId}::uuid AND ea.deleted_at IS NULL
      )
      SELECT source.email_attachment_id, em.id AS email_message_id, source.filename, em.sent_at,
        em.subject, ${imageAttachmentNoAi('em', 'source.email_attachment_id')} AS no_ai_usage
      FROM mail_sources AS source
      JOIN public.email_message AS em ON em.id = source.email_message_id
      WHERE ${readableImageAttachmentMail('em', mailboxAccess)}
        ${messageId ? sql`AND em.id = ${messageId}::uuid` : sql``}
      ORDER BY source.email_attachment_id IS NULL, em.sent_at DESC NULLS LAST,
        em.id, source.email_attachment_id
    `.execute(db)
    const mail = preferredEmailAttachmentId
      ? result.rows.find(source => source.email_attachment_id === preferredEmailAttachmentId)
      : result.rows[0]
    return mail && { ...mail, no_ai_usage: result.rows.some((source) => source.no_ai_usage) }
  }

  async readMailAttachmentImageBytesForPrincipal(input: {
    tenantId: string
    userId: string
    emailAttachmentId: string
    aiCaller: boolean
  }): Promise<AttachmentBytesResult | null> {
    const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { ...input, use: 'reading' })
    return this.readAuthorizedImageAttachment({ ...input, mailboxAccess })
  }

  private async readAuthorizedImageAttachment(input: {
    tenantId: string
    emailAttachmentId: string
    assetVersionId?: string
    mailboxAccess: PreparedObjectMailboxAccess
    aiCaller: boolean
  }): Promise<AttachmentBytesResult | null> {
    const { mailboxAccess } = input
    const sourceQuery = this.db
      .selectFrom('email_attachment as ea')
      .innerJoin('email_message as em', (join) =>
        join
          .onRef('em.id', '=', 'ea.email_message_id')
          .onRef('em.tenant_id', '=', 'ea.tenant_id')
          .onRef('em.user_id', '=', 'ea.user_id')
          .onRef('em.source_account_id', '=', 'ea.source_account_id')
          .onRef('em.source_provider', '=', 'ea.source_provider')
      )
      .leftJoin('email_attachment_source as eas', (join) =>
        join
          .on(
            'eas.email_attachment_id',
            '=',
            sql<string>`COALESCE(ea.superseded_by_attachment_id, ea.id)`
          )
          .onRef('eas.tenant_id', '=', 'ea.tenant_id')
          .onRef('eas.user_id', '=', 'ea.user_id')
          .onRef('eas.source_account_id', '=', 'ea.source_account_id')
          .onRef('eas.source_provider', '=', 'ea.source_provider')
          .onRef('eas.provider_message_id', '=', 'em.provider_message_id')
      )
      .select([
        'ea.id',
        'ea.user_id',
        'ea.mime_type',
        'ea.provider_part_id',
        'eas.email_attachment_id',
        'eas.source_provider',
        'eas.source_account_id',
        'eas.provider_message_id',
        'eas.provider_attachment_id',
        imageAttachmentNoAi('em', 'ea.id').as('no_ai_usage'),
      ])
      .where('ea.tenant_id', '=', input.tenantId)
      .where('ea.id', '=', input.emailAttachmentId)
      .where('ea.deleted_at', 'is', null)
      .where('ea.mime_type', 'like', 'image/%')
      .where(readableImageAttachmentMail('em', mailboxAccess))
      .where((eb) =>
        input.assetVersionId === undefined
          ? eb.not(
              eb.exists(
                eb
                  .selectFrom('assets as a')
                  .select('a.id')
                  .whereRef('a.id', '=', 'ea.asset_id')
                  .whereRef('a.tenant_id', '=', 'ea.tenant_id')
                  .where('a.deleted_at', 'is', null)
                  .where('a.status', '!=', 'deleted')
              )
            )
          : eb('ea.asset_version_id', '=', input.assetVersionId)
      )

    const source = await sourceQuery.executeTakeFirst()
    if (!source) return null
    if (input.aiCaller && source.no_ai_usage) {
      throw new OperationError('This image is excluded from AI use.', 'POLICY_DENIED', 403)
    }
    const {
      email_attachment_id,
      source_provider,
      source_account_id,
      provider_message_id,
      provider_attachment_id,
    } = source
    if (
      !email_attachment_id ||
      !source_provider ||
      !source_account_id ||
      !provider_message_id ||
      !provider_attachment_id ||
      source_provider === 'sara'
    ) {
      throw new OperationError(
        'This image has no downloadable provider source.',
        'MAIL_IMAGE_SOURCE_UNAVAILABLE',
        502
      )
    }

    let fetched: AttachmentBytesResult
    try {
      fetched = await withIdleDatabaseConnectionsReleased(
        () =>
          this.fetchAttachmentBytes(
            input.tenantId,
            {
              email_attachment_id,
              source_provider,
              source_account_id,
              provider_message_id,
              provider_attachment_id,
              ...(source_provider === 'google' && source.provider_part_id === provider_attachment_id
                ? { google_embedded_part_id: provider_attachment_id }
                : {}),
            },
            source.mime_type
          ),
        'contact.avatar.source'
      )
      if (!fetched.bytes.length)
        throw new ImageAttachmentUnavailableError('ATTACHMENT_BYTES_UNAVAILABLE')
    } catch (error) {
      const failure = error as {
        response?: { status?: number }
        statusCode?: number
        status?: number
        code?: string | number
      }
      const status = Number(
        failure?.response?.status ?? failure?.statusCode ?? failure?.status ?? failure?.code
      )
      const reason =
        status === 404 || status === 410 || failure?.code === 'MICROSOFT_ATTACHMENT_RAW_UNAVAILABLE'
          ? 'ATTACHMENT_DELETED_AT_PROVIDER'
          : error instanceof ImageAttachmentUnavailableError
            ? error.reason
            : failure?.code === 'MICROSOFT_ATTACHMENT_CONTENT_MISSING' ||
                failure?.code === 'MICROSOFT_ATTACHMENT_UNSUPPORTED_TYPE'
              ? 'ATTACHMENT_BYTES_UNAVAILABLE'
              : null
      if (!reason) {
        throw new OperationError(
          'Could not read the image from its mail provider.',
          'MAIL_IMAGE_FETCH_FAILED',
          502
        )
      }

      // A mailbox read grant does not authorize updates to the attachment row.
      if (source.user_id === mailboxAccess.mailboxOwnerUserId) {
        await this.db
          .updateTable('email_attachment')
          .set({ dam_error: { code: reason }, updated_at: new Date() })
          .where('id', '=', source.id)
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', source.user_id)
          .where('deleted_at', 'is', null)
          .where('source_provider', '=', source_provider)
          .where('source_account_id', '=', source_account_id)
          .execute()
      }
      throw new ImageAttachmentUnavailableError(reason)
    }

    const currentSource = await sourceQuery.executeTakeFirst()
    if (
      !currentSource ||
      currentSource.email_attachment_id !== email_attachment_id ||
      currentSource.source_provider !== source_provider ||
      currentSource.source_account_id !== source_account_id ||
      currentSource.provider_message_id !== provider_message_id ||
      currentSource.provider_attachment_id !== provider_attachment_id
    )
      return null
    if (input.aiCaller && currentSource.no_ai_usage) {
      throw new OperationError('This image is excluded from AI use.', 'POLICY_DENIED', 403)
    }
    return fetched
  }

  /**
   * Read one ordinary immutable asset version without resolving the mutable current version.
   *
   * `processing` is a byte-complete state: `enqueuePostUploadJobs` sets it only after the object
   * is stored, to mark pending DERIVATIVE work (previews, image variants, text extraction, OCR).
   * Gating on `ready` alone made every generated PDF/DOCX/SVG/PNG unreadable until an asset
   * worker drained those jobs -- forever where no worker runs -- while a PPTX (no post-upload
   * jobs, so straight to `ready`) passed. Upload-incomplete, failed and deleted versions stay out.
   */
  async readPersistedVersion(input: {
    tenantId: string
    assetVersionId: string
    maxBytes?: number
    expectedBytes?: number | null
    signal?: AbortSignal
    /** Also a `failed` version whose bytes are stored, which its checksum shows. Only derivative work
     * failed then, such as the OCR of a photo. Without a checksum the bytes never arrived. */
    withFailedDerivatives?: boolean
  }): Promise<{ bytes: Buffer; checksum: string | null } | null> {
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select(['av.storage_bucket', 'av.storage_path', 'av.checksum'])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('av.id', '=', input.assetVersionId)
      .where((eb) => {
        const complete = eb('av.status', 'in', PERSISTED_VERSION_READABLE_STATUSES)
        return input.withFailedDerivatives
          ? eb.or([complete, eb.and([eb('av.status', '=', 'failed'), eb('av.checksum', 'is not', null)])])
          : complete
      })
      .where('a.work_capture_id', 'is', null)
      .where('av.deleted_at', 'is', null)
      .where(internalToolBrokerResultExclusionPredicate('a.id'))
      .executeTakeFirst()
    if (!row) return null
    input.signal?.throwIfAborted()
    const request = getSupabaseServiceClient()
      .storage.from(row.storage_bucket)
      .download(row.storage_path)
    if (input.signal && input.maxBytes !== undefined) {
      const { signal, maxBytes, expectedBytes } = input
      const download = await request.asStream()
      if (download.error || !download.data) return null
      const reader = download.data.getReader()
      const cancel = () => { void reader.cancel().catch(() => undefined) }
      signal.addEventListener('abort', cancel, { once: true })
      const chunks: Buffer[] = []
      let size = 0
      try {
        signal.throwIfAborted()
        for (;;) {
          const { value, done } = await reader.read()
          signal.throwIfAborted()
          if (done) break
          size += value.byteLength
          if (size > maxBytes) throw new PersistedVersionReadLimitError()
          if (expectedBytes != null && size > expectedBytes) return null
          chunks.push(Buffer.from(value))
        }
        if (size === 0 || (expectedBytes != null && size !== expectedBytes)) return null
        return { bytes: Buffer.concat(chunks, size), checksum: row.checksum }
      } finally {
        signal.removeEventListener('abort', cancel)
        cancel()
        reader.releaseLock()
      }
    }
    const download = await request
    if (download.error || !download.data) return null
    const storedSize = download.data.size
    if (
      !Number.isSafeInteger(storedSize) ||
      storedSize < 0 ||
      (input.maxBytes !== undefined && storedSize === 0) ||
      (input.maxBytes !== undefined && storedSize > input.maxBytes) ||
      (input.expectedBytes !== undefined && input.expectedBytes !== null &&
        storedSize !== input.expectedBytes)
    ) return null
    const bytes = Buffer.from(await download.data.arrayBuffer())
    if (bytes.byteLength !== storedSize) return null
    return { bytes, checksum: row.checksum }
  }

  async updateAsset(input: UpdateAssetInput): Promise<any> {
    const asset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('assets', input.mailbox_access))
      .executeTakeFirst()

    if (!asset) {
      throw new AssetNotFoundError()
    }

    if (asset.work_capture_id && input.entity_links?.length) {
      throw new ValidationError(
        'Private capture attachments cannot be linked into tenant-shared entities',
        'entity_links'
      )
    }

    if (
      asset.read_only &&
      (input.title !== undefined ||
        input.description !== undefined ||
        input.tags !== undefined ||
        input.folder_ids !== undefined ||
        input.entity_links !== undefined)
    ) {
      throw new Error('Asset is read-only')
    }

    await this.assertChatLinkTargets(input.tenant_id, input.actor_id, input.entity_links)
    const patch: Record<string, any> = {
      updated_at: new Date(),
    }

    if (input.title !== undefined) patch.title = input.title
    if (input.description !== undefined) patch.description = input.description
    if (input.read_only !== undefined) patch.read_only = input.read_only
    if (input.no_ai_usage !== undefined) patch.no_ai_usage = input.no_ai_usage

    // The first write carries the scope: a PATCH on an asset that stopped being the caller's after
    // the lookup changes nothing and answers not-found; the dependent writes below follow it.
    const updateScopedAsset = async (db: Kysely<Database> | Transaction<Database>) => {
      let noAiUsageChanged = false
      // Blocking a recording blocks what was derived from it. Releasing it opens nothing that may
      // have been blocked on its own.
      const derivedIds = input.no_ai_usage
        ? await this.audioDerivedAssetIds(input.tenant_id, input.asset_id, Boolean(asset.work_capture_id), db)
        : []
      if (input.no_ai_usage !== undefined) {
        const locked = await db
          .selectFrom('assets')
          .select('no_ai_usage')
          .where(
            'id',
            'in',
            this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access, db)
          )
          .forUpdate()
          .executeTakeFirst()
        if (!locked) throw new AssetNotFoundError()
        noAiUsageChanged = locked.no_ai_usage !== input.no_ai_usage

        // Delete every version's derived segments before the flag can hide them through RLS.
        // Original bytes, canonical source text and private capture consent remain unchanged.
        if (input.no_ai_usage) {
          await db
            .deleteFrom('asset_text_segment')
            .where('tenant_id', '=', input.tenant_id)
            .where('asset_id', 'in', [input.asset_id, ...derivedIds])
            .execute()
        }
      }
      const updated = await db
        .updateTable('assets')
        .set(patch)
        .where(
          'id',
          'in',
          this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access, db)
        )
        .returning('id')
        .executeTakeFirst()
      if (!updated) throw new AssetNotFoundError()
      if (derivedIds.length > 0) {
        await db
          .updateTable('assets')
          .set({ no_ai_usage: true, updated_at: new Date() })
          .where('tenant_id', '=', input.tenant_id)
          .where('id', 'in', derivedIds)
          .execute()
      }
      if (input.no_ai_usage !== undefined) {
        await this.insertAuditLog(
          {
            tenant_id: input.tenant_id,
            asset_id: input.asset_id,
            asset_version_id: null,
            action: 'update',
            actor_id: input.actor_id,
            actor_type: 'user',
            metadata: {
              fields: Object.keys(patch).filter((key) => key !== 'updated_at'),
              ...(noAiUsageChanged
                ? { no_ai_usage_changed: true, no_ai_usage: input.no_ai_usage }
                : {}),
            },
            ...(noAiUsageChanged ? { created_at: sql<Date>`clock_timestamp()` } : {}),
          },
          db
        )
      }
    }

    const withAssetTransaction = (write: (trx: Transaction<Database>) => Promise<void>) =>
      this.db.isTransaction
        ? write(this.db as Transaction<Database>)
        : this.db.transaction().execute(write)

    if (input.folder_ids !== undefined) {
      await withAssetTransaction(async (trx) => {
        // Hold the scoped asset write and every validated destination until the replacement commits.
        await updateScopedAsset(trx)
        const folderIds = [...new Set(input.folder_ids)]
        for (const folderId of folderIds) {
          const folder = await trx
            .selectFrom('asset_folders')
            .select('id')
            .where('id', '=', folderId)
            .where('tenant_id', '=', input.tenant_id)
            .where('deleted_at', 'is', null)
            .forUpdate()
            .executeTakeFirst()
          if (!folder) throw new AssetNotFoundError('Folder not found')
        }

        await trx.deleteFrom('asset_folder_map').where('asset_id', '=', input.asset_id).execute()
        for (const folderId of folderIds) {
          await trx
            .insertInto('asset_folder_map')
            .values({ asset_id: input.asset_id, folder_id: folderId })
            .execute()
        }
      })
    } else if (input.no_ai_usage !== undefined) {
      await withAssetTransaction(updateScopedAsset)
    } else {
      await updateScopedAsset(this.db)
    }

    if (input.tags) {
      await this.db.deleteFrom('asset_tag_map').where('asset_id', '=', input.asset_id).execute()

      for (const rawTag of input.tags) {
        const name = rawTag.trim()
        if (!name) continue

        const existing = await this.db
          .selectFrom('asset_tags')
          .select(['id'])
          .where('tenant_id', '=', input.tenant_id)
          .where(sql<boolean>`lower(name) = lower(${name})`)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        const tagId =
          existing?.id ||
          (
            await this.db
              .insertInto('asset_tags')
              .values({
                tenant_id: input.tenant_id,
                name,
              })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id

        await this.db
          .insertInto('asset_tag_map')
          .values({
            asset_id: input.asset_id,
            tag_id: tagId,
          })
          .onConflict((oc) => oc.columns(['asset_id', 'tag_id']).doNothing())
          .execute()
      }
    }

    if (input.entity_links) {
      await this.replaceEntityLinks(input.asset_id, input.entity_links)
    }

    if (input.no_ai_usage === undefined) {
      await this.insertAuditLog({
        tenant_id: input.tenant_id,
        asset_id: input.asset_id,
        asset_version_id: null,
        action: 'update',
        actor_id: input.actor_id,
        actor_type: 'user',
        metadata: {
          fields: Object.keys(patch).filter((key) => key !== 'updated_at'),
        },
      })
    }

    this.queueAssetKnowledgeRefresh(input.tenant_id, input.asset_id, 'asset_update')

    return this.getById(input.tenant_id, input.asset_id, { mailbox_access: input.mailbox_access })
  }

  async softDeleteAsset(
    input: {
      tenant_id: string
      actor_id: string
      asset_id: string
    } & AssetMailboxScope
  ): Promise<void> {
    const asset = await this.db
      .selectFrom('assets')
      .select(['id', 'read_only', 'work_capture_id', 'work_capture_slot_id'])
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('assets', input.mailbox_access))
      .executeTakeFirst()

    if (!asset) {
      throw new AssetNotFoundError()
    }

    if (asset.read_only) {
      throw new Error('Asset is read-only')
    }

    const now = new Date()

    // The asset row is deleted first, and only while it is still the caller's; its versions follow.
    const deleted = await this.db
      .updateTable('assets')
      .set({
        status: 'deleted',
        deleted_at: now,
        updated_at: now,
      })
      .where(
        'id',
        'in',
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
      )
      .returning('id')
      .executeTakeFirst()
    if (!deleted) {
      throw new AssetNotFoundError()
    }

    await this.db
      .updateTable('asset_versions')
      .set({
        status: 'deleted',
        deleted_at: now,
      })
      .where('asset_id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .execute()

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: input.asset_id,
      asset_version_id: null,
      action: 'delete',
      actor_id: input.actor_id,
      actor_type: 'user',
      metadata: null,
    })

    await this.softDeleteAudioDerivedAssets(
      input.tenant_id,
      input.asset_id,
      // A capture attachment (it has a slot) keeps its derived files in the same capture.
      Boolean(asset.work_capture_id && asset.work_capture_slot_id)
    )

    this.invalidateAssetKnowledge(input.tenant_id, input.asset_id)
  }

  async softDeleteVersion(
    input: {
      tenant_id: string
      actor_id: string
      asset_id: string
      version_number: number
    } & AssetMailboxScope
  ): Promise<any> {
    const asset = await this.db
      .selectFrom('assets')
      .selectAll()
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('assets', input.mailbox_access))
      .executeTakeFirst()

    if (!asset) {
      throw new AssetNotFoundError()
    }

    if (asset.read_only) {
      throw new Error('Asset is read-only')
    }

    const versions = await this.db
      .selectFrom('asset_versions')
      .select(['id', 'version_number'])
      .where('asset_id', '=', input.asset_id)
      .where('deleted_at', 'is', null)
      .orderBy('version_number', 'desc')
      .execute()

    if (versions.length <= 1) {
      throw new Error('Cannot delete the only version')
    }

    const target = versions.find((v) => v.version_number === input.version_number)
    if (!target) {
      throw new Error('Version not found')
    }

    const deletedVersion = await this.db
      .updateTable('asset_versions')
      .set({
        status: 'deleted',
        deleted_at: new Date(),
      })
      .where('id', '=', target.id)
      .where(
        'asset_id',
        'in',
        this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
      )
      .returning('id')
      .executeTakeFirst()
    if (!deletedVersion) {
      throw new AssetNotFoundError()
    }

    const nextCurrent = versions.find((v) => v.id !== target.id)

    if (nextCurrent) {
      const nextVersionInfo = await this.db
        .selectFrom('asset_versions')
        .select(['mime', 'size_bytes', 'filename'])
        .where('id', '=', nextCurrent.id)
        .executeTakeFirst()

      await this.db
        .updateTable('assets')
        .set({
          current_version: nextCurrent.version_number,
          mime: nextVersionInfo?.mime || asset.mime,
          size_bytes: nextVersionInfo?.size_bytes || asset.size_bytes,
          original_filename: nextVersionInfo?.filename || asset.original_filename,
          updated_at: new Date(),
        })
        .where(
          'id',
          'in',
          this.writableAssetId(input.tenant_id, input.asset_id, input.mailbox_access)
        )
        .execute()
    }

    await this.insertAuditLog({
      tenant_id: input.tenant_id,
      asset_id: input.asset_id,
      asset_version_id: target.id,
      action: 'version_delete',
      actor_id: input.actor_id,
      actor_type: 'user',
      metadata: {
        version_number: input.version_number,
      },
    })

    this.queueAssetKnowledgeRefresh(input.tenant_id, input.asset_id, 'asset_version_delete')

    return this.getById(input.tenant_id, input.asset_id, { mailbox_access: input.mailbox_access })
  }

  async prepareEmailAttachmentIngest(
    input: PrepareEmailAttachmentIngestInput
  ): Promise<{ asset_id: string; asset_version_id: string }> {
    const canonical = await resolveEmailAttachmentIdentity(this.db,
      { tenantId: input.tenant_id, userId: input.user_id }, input.email_attachment_id)
    if (!canonical || canonical.email_message_id !== input.email_message_id ||
        canonical.source_provider !== input.source_provider || canonical.source_account_id !== input.source_account_id)
      throw new Error('ATTACHMENT_CANONICAL_IDENTITY_UNAVAILABLE')
    input = { ...input, email_attachment_id: canonical.id, source_object_id: canonical.source_object_id }
    if (input.index_release_source_hash) await this.assertIndexAttachmentRelease(input.email_attachment_id, input.index_release_source_hash, input)
    if (canonical.asset_id && canonical.asset_version_id) {
      const ready = await this.db.selectFrom('asset_versions as version')
        .innerJoin('assets as asset', 'asset.id', 'version.asset_id').select('version.id')
        .where('asset.id', '=', canonical.asset_id).where('asset.tenant_id', '=', input.tenant_id)
        .where('asset.owner_id', '=', input.user_id).where('asset.status', '=', 'ready')
        .where('asset.deleted_at', 'is', null).where('version.id', '=', canonical.asset_version_id)
        .where('version.status', '=', 'ready').where('version.deleted_at', 'is', null).executeTakeFirst()
      if (ready) return { asset_id: canonical.asset_id, asset_version_id: canonical.asset_version_id }
    }
    const init = await this.initIngest({
      tenant_id: input.tenant_id,
      owner_id: input.user_id,
      filename: input.filename || `${input.provider_attachment_id}.bin`,
      mime: input.mime || 'application/octet-stream',
      size: input.size_bytes,
      entity_links: [
        {
          entity_type: 'email_message',
          entity_id: input.email_message_id,
        },
      ],
      source: {
        source_provider: input.source_provider,
        source_account_id: input.source_account_id,
        source_object_id: input.source_object_id,
        source_parent_type: 'email_message',
        source_parent_id: input.email_message_id,
      },
    })

    if (input.index_release_source_hash) await this.assertIndexAttachmentRelease(input.email_attachment_id, input.index_release_source_hash, input)
    const targetStatus = init.dedup_reused && init.version_status === 'ready' ? 'ready' : 'pending'

    await this.db
      .updateTable('email_attachment')
      .set({
        asset_id: init.asset_id,
        asset_version_id: init.asset_version_id,
        dam_ingest_status: targetStatus,
        dam_error: null,
        updated_at: new Date(),
      })
      .where('id', '=', input.email_attachment_id)
      .execute()

    if (targetStatus !== 'ready') {
      const existingJob = await this.db
        .selectFrom('asset_processing_jobs')
        .select(['id'])
        .where('asset_version_id', '=', init.asset_version_id)
        .where('job_type', '=', 'attachment_ingest')
        .where('status', 'in', ['pending', 'running', 'failed'])
        .executeTakeFirst()

      if (!existingJob) {
        await this.db
          .insertInto('asset_processing_jobs')
          .values({
            tenant_id: input.tenant_id,
            asset_id: init.asset_id,
            asset_version_id: init.asset_version_id,
            job_type: 'attachment_ingest',
            status: 'pending',
            priority: 20,
            payload: {
              email_attachment_id: input.email_attachment_id,
              ...(input.index_release_source_hash ? { index_release_source_hash: input.index_release_source_hash } : {}),
              source_provider: input.source_provider,
              source_account_id: input.source_account_id,
              provider_message_id: input.provider_message_id,
              provider_attachment_id: input.provider_attachment_id,
            },
          })
          .execute()
      }
    }

    return {
      asset_id: init.asset_id,
      asset_version_id: init.asset_version_id,
    }
  }

  /** Queue optional thumbnails for ready owner-tenant images. Return null when all slots are full. */
  async enqueueMissingImageThumbnailJobs(input: {
    tenantId: string
    sourceCutoff: Date
    maxActive: number
  }): Promise<number | null> {
    if (input.tenantId !== DEMO_ASSET_PROCESSING_TENANT_ID) {
      throw new Error('Thumbnail backfill requires the Demo owner tenant.')
    }
    if (!Number.isFinite(input.sourceCutoff.getTime())) {
      throw new Error('Thumbnail backfill cutoff must be a valid timestamp.')
    }
    if (input.sourceCutoff.getTime() >= Date.now()) return 0
    const activeLimit = Math.max(1, Math.min(Math.floor(input.maxActive), 3))
    if (!Number.isFinite(activeLimit)) {
      throw new Error('Thumbnail backfill active limit must be finite.')
    }

    return this.db.transaction().execute(async (trx) => {
      // image_transform has no unique job key. Serialize only this tenant's backfill enqueue
      // calls, then exclude both active normal work and every earlier backfill attempt.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:thumbnail-backfill`}, 0))`.execute(
        trx
      )
      const active = await sql<{ count: number }>`
        SELECT count(*)::integer AS count
        FROM asset_processing_jobs
        WHERE tenant_id = ${input.tenantId}
          AND job_type = 'image_transform'
          AND payload ->> 'source' = ${THUMBNAIL_BACKFILL_SOURCE}
          AND status IN ('pending', 'running', 'failed')
      `.execute(trx)
      const slots = Math.max(0, activeLimit - Number(active.rows[0]?.count ?? 0))
      if (slots === 0) return null

      const inserted = await sql<{ id: string }>`
        INSERT INTO asset_processing_jobs (
          tenant_id, asset_id, asset_version_id, job_type, status, priority, payload
        )
        SELECT a.tenant_id, a.id, av.id, 'image_transform', 'pending', 60,
          ${JSON.stringify({ source: THUMBNAIL_BACKFILL_SOURCE, variants: [THUMBNAIL_VARIANT], format_refresh: THUMBNAIL_FORMAT_REFRESH })}::jsonb
        FROM assets a
        JOIN asset_versions av ON av.asset_id = a.id
          AND av.version_number = a.current_version
        CROSS JOIN LATERAL (
          SELECT EXISTS (
            SELECT 1 FROM asset_derivatives old_thumb
            WHERE old_thumb.asset_version_id = av.id
              AND old_thumb.variant = ${THUMBNAIL_VARIANT}
              AND old_thumb.status = 'skipped'
              AND old_thumb.metadata ->> 'mode' = 'skipped'
              AND old_thumb.metadata ->> 'reason' = 'unsupported_image_format'
              AND av.mime = ANY(${THUMBNAIL_REFRESH_MIMES}::text[])
          ) AS eligible
        ) format_refresh
        WHERE a.tenant_id = ${input.tenantId}
          AND a.work_capture_id IS NULL
          AND a.status = 'ready'
          AND a.deleted_at IS NULL
          AND av.status = 'ready'
          AND av.deleted_at IS NULL
          AND av.mime LIKE 'image/%'
          AND ${internalToolBrokerResultExclusionPredicate('a.id')}
          AND NOT EXISTS (
            SELECT 1 FROM asset_derivatives d
            WHERE d.asset_version_id = av.id AND d.variant = ${THUMBNAIL_VARIANT}
              AND (
                (d.status = 'ready' AND d.mime = 'image/webp'
                  AND d.metadata ->> 'mode' = ${THUMBNAIL_MODE}
                  AND d.width BETWEEN 1 AND ${THUMBNAIL_EDGE}
                  AND d.height BETWEEN 1 AND ${THUMBNAIL_EDGE}
                  AND d.size_bytes BETWEEN 1 AND ${THUMBNAIL_MAX_OUTPUT_BYTES})
                OR (d.status = 'skipped' AND d.metadata ->> 'mode' = 'skipped'
                  AND NOT format_refresh.eligible)
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM asset_processing_jobs j
            WHERE j.asset_version_id = av.id AND j.job_type = 'image_transform'
              AND (j.status IN ('pending', 'running', 'failed')
                OR (j.payload ->> 'source' = ${THUMBNAIL_BACKFILL_SOURCE}
                  AND NOT (format_refresh.eligible
                    AND j.status = 'completed'
                    AND j.payload ->> 'format_refresh' IS DISTINCT FROM ${String(THUMBNAIL_FORMAT_REFRESH)})))
          )
          AND now() > ${input.sourceCutoff}
        ORDER BY CASE WHEN av.created_at > ${input.sourceCutoff} THEN 0 ELSE 1 END,
          av.created_at ASC, av.id ASC
        LIMIT ${slots}
        RETURNING id
      `.execute(trx)
      return inserted.rows.length
    })
  }

  async cancelTextExtractionJob(input: {
    tenantId: string
    jobId: string
    actorId: string
    allowTenantAdmin: boolean
  }): Promise<{
    status: 'cancelled' | 'already_cancelled' | 'not_found' | 'not_cancellable'
  }> {
    const now = new Date()
    const result = await this.db.transaction().execute(async (trx) => {
      let jobQuery = trx
        .selectFrom('asset_processing_jobs as job')
        .innerJoin('assets as asset', (join) =>
          join.onRef('asset.id', '=', 'job.asset_id').onRef('asset.tenant_id', '=', 'job.tenant_id')
        )
        .select([
          'job.id',
          'job.tenant_id',
          'job.asset_id',
          'job.asset_version_id',
          'job.prepared_job_id',
          'job.job_type',
          'job.status',
          'job.attempts',
          'job.max_attempts',
          'job.last_error',
          'asset.owner_id',
        ])
        .where('job.id', '=', input.jobId)
        .where('job.tenant_id', '=', input.tenantId)
        .where('job.job_type', 'in', ['text_extract', 'ocr'])
      if (!input.allowTenantAdmin) {
        jobQuery = jobQuery.where('asset.owner_id', '=', input.actorId)
      }
      const row = await jobQuery.forUpdate().executeTakeFirst()

      if (!row) return { status: 'not_found' as const, preparedJobId: null }
      const reading = row.job_type === 'ocr' ? {
        tenantId: row.tenant_id, assetId: row.asset_id,
        assetVersionId: row.asset_version_id, jobId: row.id,
      } : null
      if (hasOwnerCancellationCode(row.last_error)) {
        if (row.prepared_job_id)
          await new PreparedWorkLedgerService(trx).cancel({
            tenantId: input.tenantId,
            preparedJobId: row.prepared_job_id,
            reason: ASSET_JOB_CANCELLED_BY_USER,
          })
        return { status: 'already_cancelled' as const, preparedJobId: row.prepared_job_id, reading }
      }
      if (!['pending', 'running', 'failed'].includes(row.status)) {
        return { status: 'not_cancellable' as const, preparedJobId: null }
      }

      const updated = await trx
        .updateTable('asset_processing_jobs')
        .set({
          status: 'failed',
          attempts: row.max_attempts,
          last_error: { code: ASSET_JOB_CANCELLED_BY_USER },
          not_before: now,
          finished_at: now,
          locked_at: null,
          locked_by: null,
          updated_at: now,
        })
        .where('id', '=', row.id)
        .where('tenant_id', '=', input.tenantId)
        .where('job_type', 'in', ['text_extract', 'ocr'])
        .where('status', 'in', ['pending', 'running', 'failed'])
        .returning('prepared_job_id')
        .executeTakeFirst()

      if (!updated) return { status: 'not_cancellable' as const, preparedJobId: null }

      await this.insertAuditLog(
        {
          tenant_id: row.tenant_id,
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
          action: 'process',
          actor_id: input.actorId,
          actor_type: 'user',
          metadata: {
            operation: 'cancel',
            job_id: row.id,
            job_type: row.job_type,
            code: ASSET_JOB_CANCELLED_BY_USER,
            reason: ASSET_JOB_CANCELLED_BY_USER,
            target_owner_id: row.owner_id,
            actor_role: row.owner_id === input.actorId ? 'owner' : 'tenant_admin',
            cancelled_at: now.toISOString(),
          },
        },
        trx
      )
      if (row.prepared_job_id)
        await new PreparedWorkLedgerService(trx).cancel({
          tenantId: input.tenantId,
          preparedJobId: row.prepared_job_id,
          reason: ASSET_JOB_CANCELLED_BY_USER,
        })
      return { status: 'cancelled' as const, preparedJobId: row.prepared_job_id, reading }
    })

    // The hook reads committed source state; never call it inside the cancellation transaction.
    if ('reading' in result && result.reading) await this.notifyAssetReadingReady(result.reading)
    return { status: result.status }
  }

  /** A waiting chat executes the existing exact-version reader now; no queue or heartbeat. */
  async readAssetNowForChat(input: ReadAssetNowForChatInput): Promise<ChatAssetReading> {
    const checkAccess = async (executor: Kysely<Database> | Transaction<Database> = this.db) => {
      if (input.signal.aborted) throw new AssetPreparationBlockedError('CHAT_READING_ABORTED', 'Chat reading was aborted.')
      await this.assertChatFileAccess({ asset_id: input.assetId, tenant_id: input.tenantId,
        user_id: input.userId, actor_tenant_id: input.tenantId })
      const { executeCanonicalAgentSourceDetailTool } =
        await import('../ai-employees/canonical/tools/executor/sourceDetailTools')
      const metadata = JSON.parse(await executeCanonicalAgentSourceDetailTool({ db: executor,
        input: { tenantId: input.tenantId, userId: input.userId, toolName: 'document_lookup_one' }, parsed: { data: { asset_id: input.assetId } },
      } as any) ?? 'null')
      if (metadata?.asset?.id !== input.assetId || metadata.asset.no_ai_usage !== false) {
        throw new OperationError('No AI access to chat file', 'CHAT_PERMISSION_DENIED', 403)
      }
      await this.assertAssetPreparationAllowed({ tenantId: input.tenantId,
        assetVersionId: input.assetVersionId }, executor)
    }
    await checkAccess()
    const version = await this.db.selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select(['version.mime', 'version.filename'])
      .where('asset.tenant_id', '=', input.tenantId).where('asset.id', '=', input.assetId)
      .where('version.id', '=', input.assetVersionId).where('version.deleted_at', 'is', null)
      .where('asset.deleted_at', 'is', null).executeTakeFirst()
    if (!version) throw new AssetNotFoundError()
    const mime = String(version.mime || '').split(';', 1)[0].trim().toLowerCase()
    if (mime !== 'application/pdf' && !(mime.startsWith('image/') &&
      resolveAssetTextExtractionSupport({ mime, filename: version.filename }).ocrSupported)) {
      throw new ChatAssetReadingError('UNSUPPORTED', 'This file does not support immediate OCR.')
    }
    const complete = async () => {
      const text = await this.db.selectFrom('asset_text').select(['coverage_status', 'metadata_json'])
        .where('asset_version_id', '=', input.assetVersionId).executeTakeFirst()
      return !!text && ['complete', 'complete_for_request'].includes(text.coverage_status) &&
        text.metadata_json?.output_truncated !== true &&
        (!mime.startsWith('image/') || text.metadata_json?.dual_reading === true)
    }
    const result = async (): Promise<ChatAssetReading> => {
      await checkAccess()
      const text = await this.db.selectFrom('asset_text').selectAll()
        .where('asset_version_id', '=', input.assetVersionId).executeTakeFirstOrThrow()
      const segments = await this.db.selectFrom('asset_text_segment').selectAll()
        .where('tenant_id', '=', input.tenantId).where('asset_version_id', '=', input.assetVersionId)
        .orderBy('segment_index', 'asc').execute()
      return { assetId: input.assetId, assetVersionId: input.assetVersionId, text, segments }
    }
    if (await complete()) return result()
    const readId = randomUUID()
    const workerId = `chat:${readId}`
    // The row is the existing durable lease/attempt, not an asynchronously dispatched job.
    // Serialize admission with another chat, and use the normal worker's status/lease CAS.
    const admission = await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-chat-reading:${input.assetVersionId}`}, 0))`.execute(trx)
      await checkAccess(trx)
      const jobs = await trx.selectFrom('asset_processing_jobs').selectAll()
        .where('tenant_id', '=', input.tenantId).where('asset_id', '=', input.assetId)
        .where('asset_version_id', '=', input.assetVersionId).where('job_type', '=', 'ocr')
        .orderBy('created_at', 'desc').forUpdate().execute()
      if (jobs.some(job => hasOwnerCancellationCode(job.last_error))) return { status: 'cancelled' as const }
      const running = jobs.find(job => job.status === 'running')
      // Never steal an active worker lease or perform a second provider reading concurrently.
      if (running) return { status: 'running' as const, jobId: running.id }
      const pending = jobs.find(job => ['pending', 'failed'].includes(job.status) && job.attempts < job.max_attempts)
      if (!pending && jobs.some(job => ['dead_letter', 'failed'].includes(job.status))) {
        return { status: 'failed' as const }
      }
      // A caller can execute an existing lease without taking over its accounting.
      // Keep the entire original identity together, even if it only contains a thread.
      const owner = providerBudgetSourceFromJob(input.tenantId, pending?.payload ?? null)
      const origin = owner.threadId || owner.messageId || owner.runId ? {} : providerBudgetSourceFields(input.tenantId)
      const lease = { status: 'running' as const, locked_by: workerId, locked_at: new Date(),
        started_at: new Date(), updated_at: new Date(),
        payload: { ...(pending?.payload ?? {}), ...origin, force_ocr: true, requested_by_chat_read: readId } }
      const claimed = pending
        ? await trx.updateTable('asset_processing_jobs').set({ ...lease, attempts: pending.attempts + 1 })
          .where('id', '=', pending.id).where('tenant_id', '=', input.tenantId)
          .where('status', 'in', ['pending', 'failed']).where('locked_at', 'is', null)
          .whereRef('attempts', '<', 'max_attempts').returning('id').executeTakeFirst()
        : await trx.insertInto('asset_processing_jobs').values({ ...lease, tenant_id: input.tenantId,
          asset_id: input.assetId, asset_version_id: input.assetVersionId, job_type: 'ocr', attempts: 1 })
          .onConflict(oc => oc.doNothing()).returning('id').executeTakeFirst()
      return claimed ? { status: 'claimed' as const, jobId: claimed.id } : { status: 'running' as const }
    })
    if (admission.status === 'running') {
      // Join the existing exact-version producer; never claim or enqueue another reading.
      for (;;) {
        if (input.signal.aborted) throw new ChatAssetReadingError('ABORTED', 'Chat reading was aborted.')
        const existing = await this.db.selectFrom('asset_processing_jobs')
          .select(['status', 'last_error'])
          .where('tenant_id', '=', input.tenantId).where('asset_id', '=', input.assetId)
          .where('asset_version_id', '=', input.assetVersionId).where('job_type', '=', 'ocr')
          .$if(Boolean(admission.jobId), query => query.where('id', '=', admission.jobId!))
          .orderBy('created_at', 'desc').executeTakeFirst()
        if (hasOwnerCancellationCode(existing?.last_error)) {
          throw new ChatAssetReadingError('CANCELLED', 'The exact file version reading was cancelled.')
        }
        if (existing?.status === 'completed') {
          await checkAccess()
          if (!(await complete())) throw new ChatAssetReadingError('FAILED', 'Canonical reading is incomplete.')
          return result()
        }
        if (existing?.status !== 'running') {
          throw new ChatAssetReadingError('FAILED', 'The exact file version could not be read.')
        }
        try {
          await delay(500, undefined, { signal: input.signal })
        } catch (error) {
          if (input.signal.aborted) throw new ChatAssetReadingError('ABORTED', 'Chat reading was aborted.')
          throw error
        }
      }
    }
    if (admission.status !== 'claimed') throw new ChatAssetReadingError(
      admission.status === 'cancelled' ? 'CANCELLED' : 'FAILED',
      'The exact file version is cancelled or exhausted its attempts.')
    const processed = await this.processClaimedJob({ jobId: admission.jobId, workerId,
      tenantId: input.tenantId, assertCanPersist: checkAccess })
    if (input.signal.aborted) throw new ChatAssetReadingError('ABORTED', 'Chat reading was aborted.')
    if (processed.status !== 'completed') throw new ChatAssetReadingError(
      processed.status === 'cancelled' ? 'CANCELLED' : 'FAILED', 'The exact file version could not be read.')
    await checkAccess()
    if (!(await complete())) throw new ChatAssetReadingError('FAILED', 'Canonical reading is incomplete.')
    return result()
  }

  async processPendingJobs(
    workerId: string,
    limit: number = 10,
    options: {
      excludeJobTypes?: AssetProcessingJobType[]
      includeJobTypes?: AssetProcessingJobType[]
      tenantIds?: string[] | null
      tenantScopeRequired?: boolean
      createdAfter?: Date
    } = {}
  ): Promise<{ processed: number; failed: number }> {
    const tenantIds = options.tenantIds ?? null
    if (options.tenantScopeRequired && !tenantIds?.length) {
      throw new Error('Asset processing requires an explicit non-empty tenant scope.')
    }
    if (options.createdAfter && !Number.isFinite(options.createdAfter.getTime())) {
      throw new Error('Asset processing cutoff must be a valid timestamp.')
    }

    const excludedJobTypes = options.excludeJobTypes?.filter(Boolean) ?? []
    const includedJobTypes = options.includeJobTypes
    if (includedJobTypes && includedJobTypes.length === 0) {
      return { processed: 0, failed: 0 }
    }

    let query = this.db
      .selectFrom('asset_processing_jobs')
      .where(
        sql<boolean>`CASE WHEN asset_processing_jobs.work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM assets capture_source WHERE capture_source.id = asset_processing_jobs.asset_id AND capture_source.deleted_at IS NULL AND capture_source.processing_authorized_at IS NOT NULL AND capture_source.no_ai_usage = false) END`
      )
      .selectAll()
      .where('status', 'in', ['pending', 'failed'])
      .whereRef('attempts', '<', 'max_attempts')
      .where('not_before', '<=', new Date())
      .where('locked_at', 'is', null)

    if (excludedJobTypes.length > 0) {
      query = query.where('job_type', 'not in', excludedJobTypes)
    }
    if (includedJobTypes) {
      query = query.where('job_type', 'in', includedJobTypes)
    }
    if (tenantIds?.length) {
      query = query.where('tenant_id', 'in', tenantIds)
    }
    if (options.createdAfter) {
      query = query.where('created_at', '>', options.createdAfter)
    }

    const rows = await query
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'asc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()

    let processed = 0
    let failed = 0

    for (const row of rows) {
      // The SQL filter is the primary fence; keep a second in-process check before claim in case
      // a future query adapter or test double returns rows outside that filter.
      if (includedJobTypes && !includedJobTypes.includes(row.job_type)) continue
      if (tenantIds?.length && !tenantIds.includes(row.tenant_id)) continue
      // Database polling has no BullMQ admission timestamp. The durable processing-job
      // creation time is its source timestamp, so old jobs stay parked at the same cutoff.
      if (
        options.createdAfter &&
        (!(row.created_at instanceof Date) ||
          row.created_at.getTime() <= options.createdAfter.getTime())
      ) {
        continue
      }

      let claim = this.db
        .updateTable('asset_processing_jobs')
        .where(
          sql<boolean>`CASE WHEN asset_processing_jobs.work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM assets capture_source WHERE capture_source.id = asset_processing_jobs.asset_id AND capture_source.deleted_at IS NULL AND capture_source.processing_authorized_at IS NOT NULL AND capture_source.no_ai_usage = false) END`
        )
        .set({
          status: 'running',
          attempts: row.attempts + 1,
          locked_at: new Date(),
          locked_by: workerId,
          started_at: new Date(),
        })
        .where('id', '=', row.id)
        .where('status', 'in', ['pending', 'failed'])
        .whereRef('attempts', '<', 'max_attempts')
        .returning(['id'])

      if (tenantIds?.length) {
        claim = claim.where('tenant_id', '=', row.tenant_id).where('tenant_id', 'in', tenantIds)
      }
      if (includedJobTypes) {
        claim = claim.where('job_type', 'in', includedJobTypes)
      }
      if (options.createdAfter) {
        claim = claim.where('created_at', '>', options.createdAfter)
      }

      const locked = await claim.executeTakeFirst()

      if (!locked) continue

      const textFailure: AssetTextFailureContext = { stage: 'source_lookup' }
      try {
        await this.executeProcessingJob({ ...row, locked_by: workerId }, undefined, textFailure)
        processed += 1
      } catch (error: any) {
        if (error instanceof AssetJobCancelledError) continue
        failed += 1
        await this.markProcessingJobFailure(
          { ...row, attempts: row.attempts + 1, locked_by: workerId },
          error,
          textFailure
        )
      }
    }

    return { processed, failed }
  }

  async discoverPendingTextExtractionJobs(
    limit: number = 50,
    options: { tenantIds?: string[] | null; createdAfter?: Date } = {}
  ): Promise<
    Array<{
      id: string
      tenant_id: string
      asset_id: string
      asset_version_id: string
      job_type: 'text_extract' | 'ocr'
      priority: number
      attempts: number
      max_attempts: number
      not_before: Date
      created_at: Date
    }>
  > {
    const tenantIds = options.tenantIds ?? null
    if (tenantIds?.length === 0) return []

    if (tenantIds?.length) {
      await Promise.all(
        tenantIds.map((tenantId) => recoverStaleAssetTextExtractionJobs(this.db, { tenantId }))
      )
    } else {
      await recoverStaleAssetTextExtractionJobs(this.db)
    }

    let query = this.db
      .selectFrom('asset_processing_jobs as job')
      .innerJoin('assets as asset', 'asset.id', 'job.asset_id')
      .innerJoin('asset_versions as version', 'version.id', 'job.asset_version_id')
      .select([
        'job.id',
        'job.tenant_id',
        'job.asset_id',
        'job.asset_version_id',
        'job.job_type',
        'job.priority',
        'job.attempts',
        'job.max_attempts',
        'job.not_before',
        'job.created_at',
      ])
      .where('job.job_type', 'in', ['text_extract', 'ocr'])
      .where('job.status', 'in', ['pending', 'failed'])
      .where(sql<boolean>`NOT ${waitingMailFileStillBlocked('job')}`)
      .where('job.not_before', '<=', new Date())
      .where('job.locked_at', 'is', null)
      .where('asset.deleted_at', 'is', null)
      .where('asset.no_ai_usage', '=', false)
      .where(
        sql<boolean>`(asset.work_capture_id IS NULL OR asset.processing_authorized_at IS NOT NULL)`
      )
      .where('version.deleted_at', 'is', null)
      .where('job.attempts', '<', sql`job.max_attempts`)
      .orderBy('job.priority', 'asc')
      .orderBy('job.created_at', 'asc')
      .limit(Math.max(1, Math.min(limit, 1000)))

    if (tenantIds?.length) {
      query = query.where('job.tenant_id', 'in', tenantIds)
    }
    if (options.createdAfter) {
      query = query.where('job.created_at', '>', options.createdAfter)
    }

    return query.execute() as Promise<
      Array<{
        id: string
        tenant_id: string
        asset_id: string
        asset_version_id: string
        job_type: 'text_extract' | 'ocr'
        priority: number
        attempts: number
        max_attempts: number
        not_before: Date
        created_at: Date
      }>
    >
  }

  /** Runs the text job of a fresh upload now instead of with the next background pass. It is the same
   * job under the same lease: nothing is read twice, and what is lost here the background pass recovers.
   * A large table or text stays with that pass: it is parsed in this process, which answers all requests. */
  async runUploadTextJobNow(input: { tenantId: string; assetVersionId: string }): Promise<void> {
    const job = await this.db
      .selectFrom('asset_processing_jobs as job')
      .innerJoin('asset_versions as version', 'version.id', 'job.asset_version_id')
      .select(['job.id', 'version.mime', 'version.filename', 'version.size_bytes'])
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.asset_version_id', '=', input.assetVersionId)
      .where('job.job_type', '=', 'text_extract')
      .where('job.status', '=', 'pending')
      .executeTakeFirst()
    if (!job) return
    const { format } = resolveAssetTextExtractionSupport({ mime: job.mime, filename: job.filename })
    const parsedHere = format === 'xlsx' || (format !== null && isSafeTextFormat(format))
    if (parsedHere && Number(job.size_bytes) > INLINE_SAFE_TEXT_UPLOAD_MAX_BYTES) return
    const lease = { jobId: job.id, tenantId: input.tenantId, workerId: `upload:${input.assetVersionId}` }
    if ((await this.claimProcessingJob(lease)).claimed) await this.processClaimedJob(lease)
  }

  async claimProcessingJob(input: {
    jobId: string
    workerId: string
    tenantId?: string
    createdAfter?: Date
  }): Promise<{ claimed: boolean; lease_until?: Date }> {
    const leaseUntil = new Date(Date.now() + 120_000)
    let query = this.db
      .updateTable('asset_processing_jobs')
      .where(
        sql<boolean>`CASE WHEN asset_processing_jobs.work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM assets capture_source WHERE capture_source.id = asset_processing_jobs.asset_id AND capture_source.deleted_at IS NULL AND capture_source.processing_authorized_at IS NOT NULL AND capture_source.no_ai_usage = false) END`
      )
      .set({
        status: 'running',
        attempts: sql`attempts + 1`,
        locked_at: new Date(),
        locked_by: input.workerId,
        started_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', input.jobId)
      .where('status', 'in', ['pending', 'failed'])
      .whereRef('attempts', '<', 'max_attempts')
      .where('not_before', '<=', new Date())
      .where('locked_at', 'is', null)
      .returning(['id'])

    if (input.tenantId) {
      query = query.where('tenant_id', '=', input.tenantId)
    }
    if (input.createdAfter) {
      query = query.where('created_at', '>', input.createdAfter)
    }

    const row = await query.executeTakeFirst()

    return {
      claimed: Boolean(row?.id),
      lease_until: row?.id ? leaseUntil : undefined,
    }
  }

  async processClaimedJob(input: {
    jobId: string
    workerId: string
    tenantId?: string
    createdAfter?: Date
    assertCanPersist?: (executor?: Kysely<Database> | Transaction<Database>) => Promise<void>
  }): Promise<{
    status: 'completed' | 'failed' | 'cancelled'
    asset_id?: string
    asset_version_id?: string
  }> {
    let query = this.db
      .selectFrom('asset_processing_jobs')
      .where(
        sql<boolean>`CASE WHEN asset_processing_jobs.work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM assets capture_source WHERE capture_source.id = asset_processing_jobs.asset_id AND capture_source.deleted_at IS NULL AND capture_source.processing_authorized_at IS NOT NULL AND capture_source.no_ai_usage = false) END`
      )
      .selectAll()
      .where('id', '=', input.jobId)
      .where('status', '=', 'running')
      .where('locked_by', '=', input.workerId)

    if (input.tenantId) {
      query = query.where('tenant_id', '=', input.tenantId)
    }
    if (input.createdAfter) {
      query = query.where('created_at', '>', input.createdAfter)
    }

    const row = await query.executeTakeFirst()

    if (!row) {
      if (await this.isOwnerCancelledProcessingJob(input.jobId, input.tenantId)) {
        return { status: 'cancelled' }
      }
      throw new Error('Claimed asset processing job not found')
    }

    if (hasOwnerCancellationCode(row.last_error)) {
      return {
        status: 'cancelled',
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
      }
    }

    const textFailure: AssetTextFailureContext = { stage: 'source_lookup' }
    try {
      await this.executeProcessingJob(row, input.assertCanPersist, textFailure)
      return {
        status: 'completed',
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
      }
    } catch (error) {
      if (
        error instanceof AssetJobCancelledError ||
        (await this.isOwnerCancelledProcessingJob(row.id, row.tenant_id))
      ) {
        return {
          status: 'cancelled',
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
        }
      }
      if (error instanceof AssetPreparationBlockedError) {
        await this.releaseProcessingJobForPolicy({
          jobId: row.id,
          tenantId: row.tenant_id,
          workerId: input.workerId,
          reason: `${error.code}:${error.message}`,
          ...(error.code === MAIL_NOT_ADMITTED ? { rereadOnRelease: true } : {}),
        })
        if (error.code === MAIL_NOT_ADMITTED) await this.finalizeAssetVersionStatus(row.asset_version_id)
        return {
          status: 'failed',
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
        }
      }
      await this.markProcessingJobFailure(row, error, textFailure)
      return {
        status: 'failed',
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
      }
    }
  }

  private async executeProcessingJob(
    row: {
      id: string
      tenant_id: string
      asset_id: string
      asset_version_id: string
      job_type: AssetProcessingJobType
      payload: any
      locked_by?: string | null
    },
    assertCanPersist?: (executor?: Kysely<Database> | Transaction<Database>) => Promise<void>,
    textFailure?: AssetTextFailureContext
  ): Promise<void> {
    const source = await this.db
      .selectFrom('assets')
      .select(['work_capture_id', 'processing_authorized_at', 'no_ai_usage'])
      .where('id', '=', row.asset_id)
      .where('tenant_id', '=', row.tenant_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (
      !source ||
      (source.work_capture_id && (!source.processing_authorized_at || source.no_ai_usage))
    ) {
      throw new AssetPreparationBlockedError('NO_AI_USAGE', 'Capture processing is not authorized.')
    }
    if (row.job_type === 'text_extract' || row.job_type === 'ocr') {
      const state = await this.getProcessingJobState({ jobId: row.id, tenantId: row.tenant_id })
      if (hasOwnerCancellationCode(state?.last_error)) throw new AssetJobCancelledError()
    }
    if (row.job_type === 'attachment_ingest') {
      await this.processAttachmentIngestJob(row.id, row.payload as AttachmentIngestPayload)
    } else if (row.job_type === 'text_extract' || row.job_type === 'ocr') {
      const type = row.job_type
      await withProviderBudgetSource(providerBudgetSourceFromJob(row.tenant_id, row.payload), () =>
        this.processTextExtractionJob(row.id, type, row.asset_version_id, row.payload,
          row.locked_by ?? null, assertCanPersist, textFailure))
    } else if (row.job_type === 'image_transform') {
      await this.processImageThumbnailJob(row)
    } else {
      await this.processDerivedPlaceholderJob(row.id, row.job_type, row.asset_version_id)
    }

    if (textFailure) textFailure.stage = 'finalize'
    const completed = await this.markJobCompleted(row.id, row.locked_by ?? null)
    if (!completed) {
      throw new Error('Asset processing lease was lost before completion')
    }
    if (!isThumbnailBackfillJob(row)) {
      await this.finalizeAssetVersionStatus(row.asset_version_id)
    }
  }

  private async markProcessingJobFailure(
    row: {
      id: string
      asset_version_id: string
      attempts: number
      max_attempts: number
      locked_by?: string | null
      job_type?: AssetProcessingJobType
      payload?: any
    },
    error: any,
    textFailure?: AssetTextFailureContext
  ): Promise<void> {
    const thumbnailFailure =
      row.job_type === 'image_transform'
        ? error instanceof ThumbnailProcessingError
          ? error
          : new ThumbnailProcessingError('THUMBNAIL_PROCESSING_FAILED', 'unexpected', true)
        : null
    const nonRetryable =
      error instanceof NonRetryableAssetIngestError || thumbnailFailure?.retryable === false
    const nextStatus: AssetProcessingJobStatus =
      nonRetryable || row.attempts >= row.max_attempts ? 'dead_letter' : 'failed'
    const retryAt =
      nextStatus === 'failed' ? new Date(Date.now() + 60_000 * Math.max(1, row.attempts)) : null

    let query = this.db
      .updateTable('asset_processing_jobs')
      .set({
        status: nextStatus,
        last_error: thumbnailFailure
          ? {
              message: thumbnailFailure.message,
              code: thumbnailFailure.code,
              class: thumbnailFailure.failureClass,
              retryable: thumbnailFailure.retryable,
              ...(thumbnailFailure.httpStatus !== null
                ? { http_status: thumbnailFailure.httpStatus }
                : {}),
              ...(thumbnailFailure.storageStatus !== null
                ? { storage_status: thumbnailFailure.storageStatus }
                : {}),
            }
          : row.job_type === 'text_extract' || row.job_type === 'ocr'
          ? {
              message: 'Asset text extraction failed.',
              cause: assetTextFailureCause(row.job_type, error, textFailure),
              ...(nonRetryable ? { retryable: false } : {}),
            }
          : {
              message: error?.message || String(error),
              ...(nonRetryable ? { code: error.code, retryable: false } : {}),
            },
        not_before: retryAt ?? new Date(),
        finished_at: new Date(),
        locked_at: null,
        locked_by: null,
      })
      .where('id', '=', row.id)
      .where('status', '=', 'running')
      .returning(['id', 'tenant_id', 'asset_id', 'asset_version_id', 'job_type'])

    if ('locked_by' in row && row.locked_by) {
      query = query.where('locked_by', '=', row.locked_by)
    }

    const updated = await query.executeTakeFirst()
    if (!updated?.id) return

    if (nextStatus === 'dead_letter' && updated.job_type === 'ocr') {
      await this.notifyAssetReadingReady({ tenantId: updated.tenant_id, assetId: updated.asset_id,
        assetVersionId: updated.asset_version_id, jobId: updated.id })
    }
    if (!isThumbnailBackfillJob(row)) {
      await this.finalizeAssetVersionStatus(row.asset_version_id)
    }
  }

  private async assertIndexAttachmentRelease(
    id: string,
    hash: string,
    expected: Partial<PrepareEmailAttachmentIngestInput>
  ): Promise<void> {
    const attachment = await this.db.selectFrom('email_attachment')
      .select(['id', 'tenant_id', 'user_id']).where('id', '=', id).executeTakeFirst()
    const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      ? new Date(env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) : null
    if (attachment && (!expected.tenant_id || expected.tenant_id === attachment.tenant_id)
      && (!expected.user_id || expected.user_id === attachment.user_id)
      && cutoff && Number.isFinite(cutoff.getTime()) && await isEmailIndexAttachmentReleased(this.db,
        { tenantId: attachment.tenant_id, userId: attachment.user_id }, id, hash, cutoff, expected)) return
    if (attachment) await this.db.updateTable('email_attachment').set({ dam_ingest_status: 'skipped',
      dam_error: { code: 'EMAIL_INDEX_RELEASE_REVOKED', message: 'Signal release is missing, revoked or stale.' },
      updated_at: new Date(),
    }).where('id', '=', id).where('tenant_id', '=', attachment.tenant_id).where('user_id', '=', attachment.user_id).execute()
    throw new NonRetryableAssetIngestError('EMAIL_INDEX_RELEASE_REVOKED', 'Signal release is missing, revoked or stale.')
  }

  private async processAttachmentIngestJob(
    jobId: string,
    payload: AttachmentIngestPayload
  ): Promise<void> {
    const attachment = await this.db
      .selectFrom('email_attachment')
      .selectAll()
      .where('id', '=', payload.email_attachment_id)
      .executeTakeFirst()

    // Alias jobs retain their history, but must not fetch/create another copy of the part.
    if (attachment?.superseded_by_attachment_id) return

    if (!attachment || !attachment.asset_id || !attachment.asset_version_id) {
      throw new Error('Attachment DAM linkage missing')
    }

    if (payload.index_release_source_hash) await this.assertIndexAttachmentRelease(attachment.id, payload.index_release_source_hash, payload)

    const version = await this.db
      .selectFrom('asset_versions')
      .selectAll()
      .where('id', '=', attachment.asset_version_id)
      .executeTakeFirst()

    if (!version) {
      throw new Error('Asset version not found')
    }

    const { findAttachmentParentMessageDates } = await import('../db/repositories/emailMessage')
    const parentMessage = await findAttachmentParentMessageDates(this.db, {
      tenantId: attachment.tenant_id,
      userId: attachment.user_id,
      messageId: attachment.email_message_id,
    })
    const localOnly = !isAfterBackgroundProcessingCutoff(
      parentMessage?.received_at ?? parentMessage?.sent_at, env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) && !payload.index_release_source_hash

    await this.db
      .updateTable('email_attachment')
      .set({
        dam_ingest_status: 'ingesting',
        updated_at: new Date(),
      })
      .where('id', '=', attachment.id)
      .execute()

    try {
      const fetchBytes = () => this.fetchAttachmentBytes(attachment.tenant_id, payload, attachment.mime_type || version.mime)
      const context = getDatabaseTenantContext()
      // DAM already owns this durable job. Narrow its platform identity to the stored owner;
      // the raw.eml reader still rejects missing/mismatched tenant and user identities.
      const bytesResult = await (payload.source_provider === 'mail_import' &&
        context?.tenantRole === 'platform_worker' && context.isPlatformAdmin
        ? runWithDatabaseTenantContext({ tenantId: attachment.tenant_id, userId: attachment.user_id,
            tenantRole: 'worker', isPlatformAdmin: false }, fetchBytes)
        : fetchBytes())
      if (payload.index_release_source_hash) await this.assertIndexAttachmentRelease(attachment.id, payload.index_release_source_hash, payload)
      const mime = await detectAssetContentMime(
        bytesResult.bytes, bytesResult.mime || attachment.mime_type || version.mime, version.filename
      ) || 'application/octet-stream'
      const size = bytesResult.bytes.byteLength

      this.validateFilePolicy(version.filename, mime || 'application/octet-stream', size)
      await this.ensureBucketExists()

      const supabase = getSupabaseServiceClient()
      const { error: uploadError } = await supabase.storage
        .from(version.storage_bucket)
        .upload(version.storage_path, bytesResult.bytes, {
          contentType: mime || undefined,
          upsert: false,
        })

      if (
        uploadError &&
        !String(uploadError.message || '')
          .toLowerCase()
          .includes('already exists')
      ) {
        throw new Error(uploadError.message || 'Storage upload failed')
      }

      if (payload.index_release_source_hash) await this.assertIndexAttachmentRelease(attachment.id, payload.index_release_source_hash, payload)
      await this.finalizeIngest({
        tenant_id: attachment.tenant_id,
        asset_id: attachment.asset_id,
        asset_version_id: attachment.asset_version_id,
        actual_size: size,
        // Of the bytes that are stored. An earlier attempt can have stored them already.
        checksum: uploadError
          ? await this.inspectStorageObject(version.storage_bucket, version.storage_path)
              .then((stored) => (stored.size_bytes === size ? stored.checksum_sha256 : undefined), () => undefined)
          : createHash('sha256').update(bytesResult.bytes).digest('hex'),
        detected_mime: mime || undefined,
      }, { skipBackgroundPreparation: localOnly })

      await this.db
        .updateTable('email_attachment')
        .set({
          dam_ingest_status: 'ready',
          dam_error: null,
          updated_at: new Date(),
        })
        .where('id', '=', attachment.id)
        .execute()

      if (payload.index_release_source_hash) console.info('Released historical mail attachment file loaded', {
        tenant_id: attachment.tenant_id, user_id: attachment.user_id, email_message_id: attachment.email_message_id,
        email_attachment_id: attachment.id, source_hash: payload.index_release_source_hash, bytes: size,
      })

      if (localOnly) {
        // Reuse the canonical local extractor; this entry point has no image-model callback.
        const localText = await this.ensureUploadedDocumentTextForRead({
          tenantId: attachment.tenant_id, userId: attachment.user_id,
          assetId: attachment.asset_id, assetVersionId: attachment.asset_version_id,
        })
        if (!localText.available) await this.db.updateTable('email_attachment').set({
          dam_error: { code: 'LOCAL_TEXT_UNAVAILABLE', message: localText.reason || 'Local extraction produced no readable text.' },
          updated_at: new Date(),
        }).where('id', '=', attachment.id).where('tenant_id', '=', attachment.tenant_id)
          .where('user_id', '=', attachment.user_id).execute()
      } else {
        await preparedObjectRegistrationService.registerEmailDerivedAssetById(
          attachment.tenant_id,
          attachment.asset_id
        )
      }
    } catch (error: any) {
      await this.db
        .updateTable('email_attachment')
        .set({
          dam_ingest_status: error?.code === 'EMAIL_INDEX_RELEASE_REVOKED' ? 'skipped' : 'failed',
          dam_error: {
            ...(error?.code === 'EMAIL_INDEX_RELEASE_REVOKED' ? { code: error.code } : {}),
            message: error?.message || String(error),
          },
          updated_at: new Date(),
        })
        .where('id', '=', attachment.id)
        .execute()

      throw error
    }
  }

  private async processDerivedPlaceholderJob(
    jobId: string,
    jobType: AssetProcessingJobType,
    assetVersionId: string
  ): Promise<void> {
    const version = await this.db
      .selectFrom('asset_versions')
      .select(['id', 'storage_path', 'storage_bucket'])
      .where('id', '=', assetVersionId)
      .executeTakeFirst()

    if (!version) {
      throw new Error('Asset version not found')
    }

    const baseDir = version.storage_path.split('/').slice(0, -1).join('/')
    const derivatives: Array<{ variant: string; path: string }> = []

    if (jobType === 'pdf_preview') {
      derivatives.push(
        {
          variant: 'pdf_first_page_preview',
          path: `${baseDir}/derived/pdf_first_page_preview.webp`,
        },
        {
          variant: 'pdf_first_page_thumb',
          path: `${baseDir}/derived/pdf_first_page_thumb.webp`,
        }
      )
    }

    // No processor has produced these variants. A source-byte copy is not a WebP thumbnail.
    const metadata = { mode: 'placeholder', reason: 'processor_not_configured' }
    for (const derivative of derivatives) {
      await this.db
        .insertInto('asset_derivatives')
        .values({
          id: randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
          asset_version_id: version.id,
          variant: derivative.variant,
          storage_bucket: version.storage_bucket,
          storage_path: derivative.path,
          mime: null,
          status: 'skipped',
          metadata,
        })
        .onConflict((oc) =>
          oc.columns(['asset_version_id', 'variant']).doUpdateSet({
            storage_path: derivative.path,
            mime: null,
            width: null,
            height: null,
            size_bytes: null,
            status: 'skipped',
            metadata,
            updated_at: new Date(),
          })
        )
        .execute()
    }

    const assetRow = await this.db
      .selectFrom('asset_versions')
      .select(['asset_id'])
      .where('id', '=', assetVersionId)
      .executeTakeFirst()

    if (assetRow?.asset_id) {
      const jobTenant = await this.db
        .selectFrom('asset_processing_jobs')
        .select('tenant_id')
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow()

      await this.insertAuditLog({
        tenant_id: jobTenant.tenant_id,
        asset_id: assetRow.asset_id,
        asset_version_id: assetVersionId,
        action: 'process',
        actor_id: null,
        actor_type: 'system',
        metadata: {
          job_type: jobType,
          derived_variants: [],
          skipped_variants: derivatives.map((d) => d.variant),
          source_copy_used: false,
        },
      })
    }
  }

  private async processImageThumbnailJob(row: {
    id: string
    tenant_id: string
    asset_id: string
    asset_version_id: string
  }): Promise<void> {
    const version = await this.db
      .selectFrom('asset_versions as av')
      .innerJoin('assets as a', 'a.id', 'av.asset_id')
      .select([
        'av.id',
        'av.version_number',
        'av.storage_bucket',
        'av.storage_path',
        'av.mime',
        'av.size_bytes',
        'a.current_version',
        'a.work_capture_id',
      ])
      .where(
        sql<boolean>`(a.work_capture_id IS NULL OR (a.processing_authorized_at IS NOT NULL AND a.no_ai_usage = false))`
      )
      .where('av.id', '=', row.asset_version_id)
      .where('av.asset_id', '=', row.asset_id)
      .where('a.tenant_id', '=', row.tenant_id)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!version) throw new Error('Asset version not found')

    const baseDir = version.storage_path.split('/').slice(0, -1).join('/')
    const thumbnailPath = `${baseDir}/derived/${THUMBNAIL_VARIANT}.webp`
    let skippedReason: string | null = null
    let thumbnail: { bytes: Buffer; width: number; height: number } | null = null
    const mime = normalizeMime(version.mime)
    const expectedFormat = THUMBNAIL_FORMAT_BY_MIME[mime]
    const sourceSize = Number(version.size_bytes)

    if (version.version_number !== version.current_version) {
      skippedReason = 'version_not_current'
    } else if (!expectedFormat) {
      skippedReason = 'unsupported_image_format'
    } else if (
      !Number.isSafeInteger(sourceSize) ||
      sourceSize <= 0 ||
      sourceSize > THUMBNAIL_MAX_INPUT_BYTES
    ) {
      skippedReason = 'input_size_out_of_bounds'
    } else {
      const supabase = getSupabaseServiceClient()
      let download
      try {
        download = await supabase.storage
          .from(version.storage_bucket)
          .download(version.storage_path)
      } catch (error) {
        throw await thumbnailStorageError(error, 'download')
      }
      if (download.error || !download.data) {
        throw await thumbnailStorageError(download.error, 'download')
      }
      if (download.data.size <= 0 || download.data.size > THUMBNAIL_MAX_INPUT_BYTES) {
        skippedReason = 'input_size_out_of_bounds'
      } else {
        let source: Buffer
        try {
          source = Buffer.from(await download.data.arrayBuffer())
        } catch {
          throw new ThumbnailProcessingError('THUMBNAIL_SOURCE_READ_FAILED', 'storage', true)
        }
        try {
          if (mime === 'image/svg+xml' && hasUnsafeSvgReferences(source)) {
            skippedReason = 'unsafe_svg_references'
          } else {
            const image = sharp(source, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS })
            if (mime === 'image/svg+xml') image.timeout({ seconds: 10 })
            const metadata = await image.metadata()
            if (
              metadata.format !== expectedFormat ||
              (mime === 'image/avif' && metadata.compression !== 'av1') ||
              !metadata.width ||
              !metadata.height ||
              metadata.width * metadata.height > THUMBNAIL_MAX_INPUT_PIXELS
            ) {
              skippedReason = 'invalid_or_unsupported_image'
            } else if ((metadata.pages || 1) > 1) {
              skippedReason = 'animated_or_multipage_image'
            } else {
              for (const quality of [75, 50]) {
                const outputImage = sharp(source, { limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS })
                if (mime === 'image/svg+xml') outputImage.timeout({ seconds: 10 })
                const output = await outputImage
                  .rotate()
                  .resize(THUMBNAIL_EDGE, THUMBNAIL_EDGE, {
                    fit: 'inside',
                    withoutEnlargement: true,
                  })
                  .webp({ quality })
                  .toBuffer({ resolveWithObject: true })
                if (
                  output.info.format === 'webp' &&
                  output.info.width > 0 &&
                  output.info.width <= THUMBNAIL_EDGE &&
                  output.info.height > 0 &&
                  output.info.height <= THUMBNAIL_EDGE &&
                  output.data.byteLength > 0 &&
                  output.data.byteLength <= THUMBNAIL_MAX_OUTPUT_BYTES
                ) {
                  thumbnail = {
                    bytes: output.data,
                    width: output.info.width,
                    height: output.info.height,
                  }
                  break
                }
              }
              if (!thumbnail) skippedReason = 'output_size_out_of_bounds'
            }
          }
        } catch {
          skippedReason = 'invalid_or_unsupported_image'
        }
      }
    }

    if (version.work_capture_id)
      await this.assertAssetPreparationAllowed({
        tenantId: row.tenant_id,
        assetVersionId: version.id,
      })
    if (thumbnail) {
      const supabase = getSupabaseServiceClient()
      let upload
      try {
        upload = await supabase.storage
          .from(version.storage_bucket)
          .upload(thumbnailPath, thumbnail.bytes, { contentType: 'image/webp', upsert: true })
      } catch (error) {
        throw await thumbnailStorageError(error, 'upload')
      }
      if (upload.error) throw await thumbnailStorageError(upload.error, 'upload')
    }

    if (version.work_capture_id)
      await this.assertAssetPreparationAllowed({
        tenantId: row.tenant_id,
        assetVersionId: version.id,
      })
    await this.db
      .insertInto('asset_derivatives')
      .values({
        id: randomUUID(),
        created_at: new Date(),
        updated_at: new Date(),
        asset_version_id: version.id,
        variant: THUMBNAIL_VARIANT,
        storage_bucket: version.storage_bucket,
        storage_path: thumbnailPath,
        mime: thumbnail ? 'image/webp' : null,
        width: thumbnail?.width ?? null,
        height: thumbnail?.height ?? null,
        size_bytes: thumbnail?.bytes.byteLength ?? null,
        status: thumbnail ? 'ready' : 'skipped',
        metadata: thumbnail
          ? { mode: THUMBNAIL_MODE, edge: THUMBNAIL_EDGE }
          : { mode: 'skipped', reason: skippedReason },
      })
      .onConflict((oc) =>
        oc.columns(['asset_version_id', 'variant']).doUpdateSet({
          storage_bucket: version.storage_bucket,
          storage_path: thumbnailPath,
          mime: thumbnail ? 'image/webp' : null,
          width: thumbnail?.width ?? null,
          height: thumbnail?.height ?? null,
          size_bytes: thumbnail?.bytes.byteLength ?? null,
          status: thumbnail ? 'ready' : 'skipped',
          metadata: thumbnail
            ? { mode: THUMBNAIL_MODE, edge: THUMBNAIL_EDGE }
            : { mode: 'skipped', reason: skippedReason },
          updated_at: new Date(),
        })
      )
      .execute()

    for (const variant of ['preview_1024', 'optimized_webp']) {
      const path = `${baseDir}/derived/${variant}.webp`
      await this.db
        .insertInto('asset_derivatives')
        .values({
          id: randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
          asset_version_id: version.id,
          variant,
          storage_bucket: version.storage_bucket,
          storage_path: path,
          mime: null,
          status: 'skipped',
          metadata: { mode: 'placeholder', reason: 'processor_not_configured' },
        })
        .onConflict((oc) =>
          oc.columns(['asset_version_id', 'variant']).doUpdateSet({
            mime: null,
            width: null,
            height: null,
            size_bytes: null,
            status: 'skipped',
            metadata: { mode: 'placeholder', reason: 'processor_not_configured' },
            updated_at: new Date(),
          })
        )
        .execute()
    }

    await this.insertAuditLog({
      tenant_id: row.tenant_id,
      asset_id: row.asset_id,
      asset_version_id: row.asset_version_id,
      action: 'process',
      actor_id: null,
      actor_type: 'system',
      metadata: {
        job_type: 'image_transform',
        derived_variants: thumbnail ? [THUMBNAIL_VARIANT] : [],
        skipped_variants: thumbnail
          ? ['preview_1024', 'optimized_webp']
          : [THUMBNAIL_VARIANT, 'preview_1024', 'optimized_webp'],
        ...(skippedReason ? { thumbnail_reason: skippedReason } : {}),
        source_copy_used: false,
      },
    })
  }

  private async processTextExtractionJob(
    jobId: string,
    jobType: AssetProcessingJobType,
    assetVersionId: string,
    payload: Record<string, any>,
    workerId: string | null,
    assertCanPersist?: (executor?: Kysely<Database> | Transaction<Database>) => Promise<void>,
    textFailure?: AssetTextFailureContext
  ): Promise<void> {
    const job = await this.db
      .selectFrom('asset_processing_jobs')
      .select(['tenant_id', 'status', 'locked_by', 'last_error'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow()
    if (hasOwnerCancellationCode(job.last_error)) throw new AssetJobCancelledError()
    if (job.status !== 'running' || (workerId && job.locked_by !== workerId)) {
      throw new Error('Asset processing lease was lost before text extraction')
    }
    const jobTenant = { tenant_id: job.tenant_id }

    await this.assertAssetPreparationAllowed({
      tenantId: jobTenant.tenant_id,
      assetVersionId,
    })

    const version = await this.db
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select(['version.id', 'version.asset_id', 'version.storage_bucket', 'version.storage_path', 'version.filename', 'version.mime', 'asset.owner_id',
        mailAttachmentAssetFlag('asset.id', jobTenant.tenant_id).as('is_mail_attachment')])
      .where('asset.tenant_id', '=', jobTenant.tenant_id)
      .where('version.id', '=', assetVersionId)
      .executeTakeFirst()

    if (!version) {
      if (textFailure) textFailure.code = 'ASSET_VERSION_NOT_FOUND'
      throw new Error('Asset version not found')
    }

    if (textFailure) textFailure.stage = 'storage_download'
    const supabase = getSupabaseServiceClient()
    const download = await supabase.storage
      .from(version.storage_bucket)
      .download(version.storage_path)
    if (download.error || !download.data) {
      if (textFailure) textFailure.code = (download.error as { code?: unknown } | null)?.code
      throw new Error(download.error?.message || 'Failed to download source for text extraction')
    }

    const bytes = Buffer.from(await download.data.arrayBuffer())
    const mime = String(version.mime || '').toLowerCase()

    if (textFailure) textFailure.stage = 'source_lookup'
    const startedAt = new Date()
    const currentTextBeforeExtraction = await this.loadCanonicalAssetText(assetVersionId)
    const ocrCheckpoint: OcrPage[] = []
    if (jobType === 'ocr' && currentTextBeforeExtraction?.textSource === 'ocr') {
      const stored = await this.db.selectFrom('asset_text_segment')
        .select(['page_number', 'text_exact', 'metadata_json'])
        .where('tenant_id', '=', jobTenant.tenant_id)
        .where('asset_version_id', '=', assetVersionId)
        .orderBy('segment_index', 'asc').execute()
      for (const [index, segment] of stored.entries()) {
        const metadata = segment.metadata_json
        if (segment.page_number && metadata?.ocr_page_algorithm === OCR_PAGE_ALGORITHM) {
          // joinStructuredSegments appends its separator to each non-final segment.
          const text = index < stored.length - 1 && segment.text_exact.endsWith('\n\n')
            ? segment.text_exact.slice(0, -2) : segment.text_exact
          ocrCheckpoint.push({ pageNumber: Number(segment.page_number), text,
            metadata: metadata as OcrPage['metadata'] })
        }
      }
    }
    // Resolve original mail time only for background image OCR. Asset/job arrival times are not authority.
    let imageModelCutoff: AssetTextExtractionInput['imageModelCutoff']
    if (['jpeg', 'png', 'heic', 'webp'].includes(
      resolveAssetTextExtractionSupport({ mime, filename: version.filename }).format ?? '') &&
      version.is_mail_attachment && env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) {
      const parents = await sql<{ occurred_at: Date | null }>`
        WITH scoped_version AS (
          SELECT a.id FROM public.assets a
          JOIN public.asset_versions v ON v.asset_id = a.id
          WHERE a.tenant_id = ${jobTenant.tenant_id}::uuid
            AND a.id = ${version.asset_id}::uuid AND v.id = ${assetVersionId}::uuid
        ), parent_ids AS (
          SELECT e.email_message_id AS id FROM public.email_attachment e
          JOIN scoped_version a ON a.id = e.asset_id
          WHERE e.tenant_id = ${jobTenant.tenant_id}::uuid AND e.deleted_at IS NULL
            AND e.asset_version_id = ${assetVersionId}::uuid
          UNION
          SELECT s.source_parent_id FROM public.asset_sources s
          JOIN scoped_version a ON a.id = s.asset_id
          WHERE s.source_parent_type = 'email_message'
          UNION
          SELECT e.email_message_id FROM public.asset_sources s
          JOIN scoped_version a ON a.id = s.asset_id
          LEFT JOIN public.email_attachment e ON e.id = s.source_parent_id
            AND e.tenant_id = ${jobTenant.tenant_id}::uuid AND e.deleted_at IS NULL
            AND e.asset_version_id = ${assetVersionId}::uuid
          WHERE s.source_parent_type = 'email_attachment'
        )
        SELECT COALESCE(m.received_at, m.sent_at) AS occurred_at FROM parent_ids p
        LEFT JOIN public.email_message m ON m.id = p.id
          AND m.tenant_id = ${jobTenant.tenant_id}::uuid AND m.deleted_at IS NULL
      `.execute(this.db)
      imageModelCutoff = resolveMailImageModelCutoff({ isMailAttachment: true,
        parentTimes: parents.rows.map(row => row.occurred_at),
        cutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC })
    }
    // The Tesseract text is stored either way. Only the image model needs an admitted mail.
    if (jobType === 'ocr' && !imageModelCutoff && version.is_mail_attachment && !fileReadRequested(payload) &&
      !await readMailFileAllowsModel(this.db, { tenantId: jobTenant.tenant_id, assetId: version.asset_id }) &&
      ['jpeg', 'png', 'heic', 'webp'].includes(resolveAssetTextExtractionSupport({ mime, filename: version.filename }).format ?? '')) {
      imageModelCutoff = { skipped: true, reason: 'mail_not_admitted', cutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC ?? 'none' }
    }
    const waitsForMail = imageModelCutoff?.reason === 'mail_not_admitted'
    const markChatReadCompletion = (result: AssetTextExtractionResult) => {
      if (typeof payload.requested_by_chat_read === 'string' &&
        ['complete', 'complete_for_request'].includes(String(result.metadata.coverage_status))) {
        result.metadata.chat_read_completed = { read_id: payload.requested_by_chat_read }
      }
    }
    let checkpointPromoted = false
    const persistOcrProgress = async (progress: AssetTextExtractionResult) => {
      // The final page checkpoint can itself be the canonical promotion.
      markChatReadCompletion(progress)
      if (textFailure) textFailure.stage = 'persist'
      await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-text-write:${assetVersionId}`}, 0))`.execute(trx)
        const liveJob = await trx.selectFrom('asset_processing_jobs')
          .select(['status', 'locked_by', 'last_error'])
          .where('id', '=', jobId).where('tenant_id', '=', jobTenant.tenant_id)
          .forUpdate().executeTakeFirst()
        if (hasOwnerCancellationCode(liveJob?.last_error)) throw new AssetJobCancelledError()
        if (!liveJob || liveJob.status !== 'running' || (workerId && liveJob.locked_by !== workerId)) {
          throw new Error('Asset processing lease was lost before OCR checkpoint persistence')
        }
        if (assertCanPersist) await assertCanPersist(trx)
        await this.assertAssetPreparationAllowed({ tenantId: jobTenant.tenant_id, assetVersionId }, trx)
        await this.promoteAssetText(assetVersionId, progress, trx)
      })
      checkpointPromoted = true
      if (textFailure) textFailure.stage = 'extract'
    }
    if (textFailure) textFailure.stage = 'extract'
    const extractionResult =
      jobType === 'ocr' && !shouldRunOcrForCurrentText(currentTextBeforeExtraction, payload)
        ? buildSkippedTextExtractionResult({
            source: 'ocr',
            reason: 'ocr_skipped_existing_readable_text',
            metadata: {
              existing_text_source: currentTextBeforeExtraction?.textSource ?? null,
              existing_normalized_char_count: currentTextBeforeExtraction
                ? currentTextBeforeExtraction.textPlain.replace(/\s+/g, ' ').trim().length
                : 0,
            },
          })
        : (await this.takenOverReading({ tenantId: jobTenant.tenant_id, assetVersionId, kind: jobType, jobId }, payload)) ??
          (await extractTextFromBytes({
            bytes,
            mime,
            filename: version.filename,
            jobType,
            payload,
            presentationServiceUrl: ['ppt', 'pptx', 'pps', 'ppsx', 'potx'].includes(
              resolveAssetTextExtractionSupport({ mime, filename: version.filename }).format ?? '')
              ? await audioPresentationSettingsService.getGotenbergUrl(jobTenant.tenant_id) : undefined,
            ...(jobType === 'ocr' ? { ocrCheckpoint, onOcrProgress: persistOcrProgress } : {}),
            imageModelCutoff,
            readImagePage: documentImageReader({
              tenantId: jobTenant.tenant_id, userId: version.owner_id, assetVersionId,
              checkAccess: async () => {
                await this.assertAssetPreparationAllowed({ tenantId: jobTenant.tenant_id, assetVersionId })
                const live = await this.db.selectFrom('asset_processing_jobs')
                  .select(['status', 'locked_by', 'last_error'])
                  .where('tenant_id', '=', jobTenant.tenant_id).where('id', '=', jobId).executeTakeFirst()
                if (hasOwnerCancellationCode(live?.last_error)) throw new AssetJobCancelledError()
                if (!live || live.status !== 'running' || (workerId && live.locked_by !== workerId)) {
                  throw new Error('Asset processing lease was lost before document image reading')
                }
                if (assertCanPersist) await assertCanPersist()
              },
            }),
          }))
    markChatReadCompletion(extractionResult)
    if (textFailure) textFailure.stage = 'persist'
    const finishedAt = new Date()

    await this.assertAssetPreparationAllowed({
      tenantId: jobTenant.tenant_id,
      assetVersionId,
    })
    const promoted = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-text-write:${assetVersionId}`}, 0))`.execute(
        trx
      )
      const liveJob = await trx
        .selectFrom('asset_processing_jobs')
        .select(['status', 'locked_by', 'last_error'])
        .where('id', '=', jobId)
        .where('tenant_id', '=', jobTenant.tenant_id)
        .forUpdate()
        .executeTakeFirst()
      if (hasOwnerCancellationCode(liveJob?.last_error)) throw new AssetJobCancelledError()
      if (
        !liveJob ||
        liveJob.status !== 'running' ||
        (workerId && liveJob.locked_by !== workerId)
      ) {
        throw new Error('Asset processing lease was lost before text could be persisted')
      }
      if (assertCanPersist) {
        try {
          await assertCanPersist(trx)
        } catch (error) {
          throw new AssetPreparationBlockedError(
            'PREPARED_WORK_CANCELLED',
            error instanceof Error ? error.message : 'Prepared work is no longer active.'
          )
        }
      }

      await this.assertAssetPreparationAllowed(
        { tenantId: jobTenant.tenant_id, assetVersionId },
        trx
      )
      await this.recordTextExtractionAttempt(
        {
          tenant_id: jobTenant.tenant_id,
          asset_id: version.asset_id,
          asset_version_id: assetVersionId,
          asset_processing_job_id: jobId,
          result: extractionResult,
          started_at: startedAt,
          finished_at: finishedAt,
        },
        trx
      )

      const currentTextAfterExtraction = await this.loadCanonicalAssetText(assetVersionId, trx)
      const currentCoverage = await trx.selectFrom('asset_text')
        .select(['coverage_status', 'extraction_version'])
        .where('asset_version_id', '=', assetVersionId).executeTakeFirst()
      // This explicit presentation request needs complete fresh source, rather than an unverified
      // legacy default. Same source and canonical quality preserve the quality preference; the
      // promoted text and provenance are the actual fresh output, not a relabel of historical OCR.
      const verifiesLegacy =
        payload.force === true && payload.requested_by_tool === 'presentation_create' &&
        currentCoverage?.coverage_status === 'legacy_exact_available' &&
        currentCoverage.extraction_version === 'legacy.asset_text.v0' &&
        currentTextAfterExtraction?.textSource === extractionResult.source &&
        extractionResult.status === 'completed' &&
        ['complete', 'complete_for_request'].includes(String(extractionResult.metadata.coverage_status)) &&
        extractionResult.metadata.output_truncated === false &&
        classifyQualityState(currentTextAfterExtraction.textSource,
          normalizeExtractedText(currentTextAfterExtraction.textPlain, Number.POSITIVE_INFINITY).length) ===
          extractionResult.qualityState
      // A complete reading taken over from the same content replaces an incomplete one, however little longer it is.
      const completesByTakeOver = Boolean(extractionResult.metadata.taken_over_from) &&
        !['complete', 'complete_for_request'].includes(String(currentCoverage?.coverage_status))
      const shouldPromote = shouldPromoteTextAttempt(currentTextAfterExtraction, extractionResult) ||
        verifiesLegacy || completesByTakeOver
      if (shouldPromote) {
        await this.promoteAssetText(assetVersionId, extractionResult, trx)
      }
      return shouldPromote || checkpointPromoted
    })

    if (jobType === 'ocr' && extractionResult.status !== 'skipped' && !waitsForMail &&
      !['complete', 'complete_for_request'].includes(String(extractionResult.metadata.coverage_status))) {
      // The existing job retry resumes canonical page checkpoints, rather than declaring success.
      if (textFailure) {
        textFailure.stage = 'extract'
        textFailure.code = extractionResult.metadata.failure_code
      }
      throw new Error(extractionResult.errors.join(' ') ||
        `OCR ist unvollständig: ${extractionResult.metadata.covered_pages ?? 0} von ${extractionResult.pageCount ?? '?'} Seiten.`)
    }

    if (textFailure) textFailure.stage = 'finalize'
    if (jobType === 'ocr') {
      let dualReadingReady = promoted && extractionResult.metadata.dual_reading === true
      if (extractionResult.status === 'skipped') {
        // A previous attempt can commit the reading before its notification fails.
        // Reuse that exact canonical result rather than rereading pixels or losing the wake.
        const canonical = await this.db.selectFrom('asset_text').select('metadata_json')
          .where('asset_version_id', '=', assetVersionId).executeTakeFirst()
        dualReadingReady = canonical?.metadata_json?.dual_reading === true
      }
      if (dualReadingReady) await this.notifyAssetReadingReady({ tenantId: jobTenant.tenant_id,
        assetId: version.asset_id, assetVersionId, jobId })
    }

    if (promoted) {
      try {
        await ensurePreparedRetrievalArrival({
          tenantId: jobTenant.tenant_id,
          userId: getDatabaseTenantContext()?.userId || version.owner_id,
          objectType: 'asset',
          objectId: version.asset_id,
          assetVersionId,
        })
      } catch {
        console.warn('[AssetService] Retrieval arrival failed after committed text extraction', {
          tenantId: jobTenant.tenant_id,
          assetId: version.asset_id,
          assetVersionId,
        })
      }
    }

    await this.insertAuditLog({
      tenant_id: jobTenant.tenant_id,
      asset_id: version.asset_id,
      asset_version_id: assetVersionId,
      action: 'process',
      actor_id: null,
      actor_type: 'system',
      metadata: {
        job_type: jobType,
        extraction_status: extractionResult.status,
        extraction_quality: extractionResult.qualityState,
        extracted_length: extractionResult.normalizedCharCount,
        text_source: extractionResult.source,
        page_count: extractionResult.pageCount,
        canonical_promoted: promoted,
        warnings: extractionResult.warnings,
        errors: extractionResult.errors,
      },
    })

    void preparedObjectRegistrationService
      .registerAssetById(jobTenant.tenant_id, version.asset_id)
      .catch((error) => {
        console.error('[AssetService] Failed to register prepared asset after text extraction', {
          tenantId: jobTenant.tenant_id,
          assetId: version.asset_id,
          error,
        })
      })

    if (promoted) {
      this.queueAssetKnowledgeRefresh(jobTenant.tenant_id, version.asset_id, 'asset_text_extract')
    }
    // A reading taken over needed no image model, so nothing is left to wait for.
    if (waitsForMail && !extractionResult.metadata.taken_over_from) throw new AssetPreparationBlockedError(MAIL_NOT_ADMITTED, 'Only the image model waits for an admitted mail.')
  }

  /** An explicit order to read again is an order to read again. A chat that waits for a photo gives none, and neither
   * does the second run of a picture that waited for its mail. */
  private async takenOverReading(
    reading: { tenantId: string; assetVersionId: string; kind: AssetProcessingJobType; jobId: string },
    payload: Record<string, any>
  ): Promise<AssetTextExtractionResult | null> {
    const { kind } = reading
    const again = payload.force === true || payload.force_ocr === true || payload.forceOcr === true
    const ordered = again && !payload.requested_by_chat_read && !payload.reread_on_release
    if ((kind !== 'text_extract' && kind !== 'ocr') || ordered) return null
    return readingOfSameContent(this.db, { ...reading, kind })
  }

  private async notifyAssetReadingReady(input: {
    tenantId: string; assetId: string; assetVersionId: string; jobId: string
  }): Promise<void> {
    const { ChatTurnLifecycleService } = await import('./chat/ChatTurnLifecycleService')
    await new ChatTurnLifecycleService(this.db).notifyAssetReadingReady(input)
  }

  private async assertAssetPreparationAllowed(
    input: {
      tenantId: string
      assetVersionId: string
    },
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<void> {
    const source = await executor
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select([
        'asset.no_ai_usage',
        'asset.work_capture_id',
        'asset.processing_authorized_at',
        'asset.deleted_at as asset_deleted_at',
        'version.deleted_at',
      ])
      .where('asset.tenant_id', '=', input.tenantId)
      .where('version.id', '=', input.assetVersionId)
      .$if(executor.isTransaction, (qb) => qb.forShare('asset'))
      .executeTakeFirst()

    if (!source || source.asset_deleted_at || source.deleted_at) {
      throw new AssetPreparationBlockedError(
        'SOURCE_DELETED',
        'The asset source was deleted before prepared output could be persisted.'
      )
    }
    if (source.no_ai_usage || (source.work_capture_id && !source.processing_authorized_at)) {
      throw new AssetPreparationBlockedError(
        'NO_AI_USAGE',
        'The asset source no longer permits AI preparation.'
      )
    }
  }

  private async loadCanonicalAssetText(
    assetVersionId: string,
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<CanonicalAssetTextSnapshot | null> {
    const row = await executor
      .selectFrom('asset_text')
      .select(['text_plain', 'text_source', 'confidence', 'coverage_status', 'metadata_json'])
      .where('asset_version_id', '=', assetVersionId)
      .executeTakeFirst()

    if (!row) return null
    return {
      textPlain: row.text_plain,
      textSource: row.text_source as AssetTextSource,
      confidence: row.confidence == null ? null : Number(row.confidence),
      coverageStatus: row.coverage_status,
      readInChat: row.metadata_json?.chat_read_completed != null,
    }
  }

  private async recordTextExtractionAttempt(
    input: {
      tenant_id: string
      asset_id: string
      asset_version_id: string
      asset_processing_job_id: string | null
      result: AssetTextExtractionResult
      started_at: Date
      finished_at: Date
    },
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<void> {
    await executor
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: input.tenant_id,
        asset_id: input.asset_id,
        asset_version_id: input.asset_version_id,
        asset_processing_job_id: input.asset_processing_job_id,
        source: input.result.source,
        status: input.result.status,
        quality_state: input.result.qualityState,
        char_count: input.result.charCount,
        normalized_char_count: input.result.normalizedCharCount,
        page_count: input.result.pageCount,
        confidence: input.result.confidence,
        warnings_json: sql`${JSON.stringify(input.result.warnings)}::jsonb`,
        errors_json: sql`${JSON.stringify(input.result.errors)}::jsonb`,
        metadata: sql`${JSON.stringify({
          ...input.result.metadata,
          readiness_contract_version: PREPARED_ASSET_READINESS_CONTRACT_VERSION,
          readiness_algorithm_version:
            input.result.source === 'ocr'
              ? PREPARED_ASSET_ALGORITHM_VERSIONS.ocr
              : PREPARED_ASSET_ALGORITHM_VERSIONS.native_text,
          readiness_config_version:
            input.result.source === 'ocr'
              ? PREPARED_ASSET_CONFIG_VERSIONS.ocr
              : PREPARED_ASSET_CONFIG_VERSIONS.native_text,
        })}::jsonb`,
        started_at: input.started_at,
        finished_at: input.finished_at,
      })
      .execute()
  }

  private async promoteAssetText(
    assetVersionId: string,
    result: AssetTextExtractionResult,
    executor?: Kysely<Database> | Transaction<Database>
  ): Promise<void> {
    const queryExecutor = executor ?? this.db
    const source = await queryExecutor
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select(['asset.tenant_id', 'asset.id as asset_id', 'asset.work_capture_id'])
      .where('version.id', '=', assetVersionId)
      .executeTakeFirstOrThrow()
    const contentHash = createHash('sha256').update(result.text, 'utf8').digest('hex')
    const coverageStatus = String(result.metadata.coverage_status || 'complete_for_request')
    const segments =
      result.segments && result.segments.length > 0
        ? result.segments.map((segment, index) => ({
            text: segment.text,
            start: segment.charStart,
            end: segment.charEnd,
            index,
            kind: segment.kind,
            pageNumber: segment.pageNumber ?? null,
            sheetName: segment.sheetName ?? null,
            rowStart: segment.rowStart ?? null,
            rowEnd: segment.rowEnd ?? null,
            metadata: segment.metadata ?? {},
          }))
        : buildOverlappingAssetTextSegments(result.text, { source: result.source }).map(
            (segment, index) => ({
              text: segment.text,
              start: segment.charStart,
              end: segment.charEnd,
              index,
              kind: segment.kind,
              pageNumber: null,
              sheetName: null,
              rowStart: null,
              rowEnd: null,
              metadata: {},
            })
          )

    const persist = async (trx: Kysely<Database> | Transaction<Database>) => {
      // Serialize segment persistence with no_ai_usage transitions for every asset.
      await this.assertAssetPreparationAllowed(
        { tenantId: source.tenant_id, assetVersionId },
        trx
      )
      await trx
        .insertInto('asset_text')
        .values({
          asset_version_id: assetVersionId,
          text_plain: result.text,
          text_search: result.normalizedText,
          text_source: result.source,
          confidence: result.confidence,
          char_count: result.text.length,
          content_hash: contentHash,
          coverage_status: coverageStatus,
          extraction_version: 'asset_text.v1',
          metadata_json: {
            ...result.metadata,
            readiness_contract_version: PREPARED_ASSET_READINESS_CONTRACT_VERSION,
            readiness_algorithm_version:
              result.source === 'ocr'
                ? PREPARED_ASSET_ALGORITHM_VERSIONS.ocr
                : PREPARED_ASSET_ALGORITHM_VERSIONS.native_text,
            readiness_config_version:
              result.source === 'ocr'
                ? PREPARED_ASSET_CONFIG_VERSIONS.ocr
                : PREPARED_ASSET_CONFIG_VERSIONS.native_text,
          },
        })
        .onConflict((oc) =>
          oc.column('asset_version_id').doUpdateSet({
            text_plain: result.text,
            text_search: result.normalizedText,
            text_source: result.source,
            confidence: result.confidence,
            char_count: result.text.length,
            content_hash: contentHash,
            coverage_status: coverageStatus,
            extraction_version: 'asset_text.v1',
            metadata_json: {
              ...result.metadata,
              readiness_contract_version: PREPARED_ASSET_READINESS_CONTRACT_VERSION,
              readiness_algorithm_version:
                result.source === 'ocr'
                  ? PREPARED_ASSET_ALGORITHM_VERSIONS.ocr
                  : PREPARED_ASSET_ALGORITHM_VERSIONS.native_text,
              readiness_config_version:
                result.source === 'ocr'
                  ? PREPARED_ASSET_CONFIG_VERSIONS.ocr
                  : PREPARED_ASSET_CONFIG_VERSIONS.native_text,
            },
            updated_at: new Date(),
          })
        )
        .execute()

      await trx
        .deleteFrom('asset_text_segment')
        .where('asset_version_id', '=', assetVersionId)
        .execute()

      if (segments.length > 0) {
        await trx
          .insertInto('asset_text_segment')
          .values(
            segments.map((segment) => ({
              tenant_id: source.tenant_id,
              asset_id: source.asset_id,
              asset_version_id: assetVersionId,
              segment_index: segment.index,
              segment_kind: segment.kind,
              text_exact: segment.text,
              text_search: normalizeExtractedText(segment.text),
              char_start: segment.start,
              char_end: segment.end,
              page_number: segment.pageNumber,
              sheet_name: segment.sheetName,
              row_start: segment.rowStart,
              row_end: segment.rowEnd,
              extraction_version: ASSET_TEXT_SEGMENT_ALGORITHM_VERSION,
              content_hash: createHash('sha256').update(segment.text, 'utf8').digest('hex'),
              metadata_json: {
                text_source: result.source,
                coverage_status: coverageStatus,
                ...segment.metadata,
                readiness_contract_version: PREPARED_ASSET_READINESS_CONTRACT_VERSION,
                readiness_algorithm_version: ASSET_TEXT_SEGMENT_ALGORITHM_VERSION,
                readiness_config_version: PREPARED_ASSET_CONFIG_VERSIONS.segments,
              },
            }))
          )
          .execute()
      }
    }
    if (queryExecutor.isTransaction) await persist(queryExecutor)
    else await queryExecutor.transaction().execute(persist)
  }

  async completeClaimedProcessingJobAsReusable(input: {
    tenantId: string
    jobId: string
    workerId: string
    readinessFingerprint: string
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('asset_processing_jobs')
      .set({
        status: 'completed',
        locked_at: null,
        locked_by: null,
        finished_at: new Date(),
        last_error: null,
        updated_at: new Date(),
        payload: sql`payload || ${JSON.stringify({
          readiness_reused: true,
          readiness_fingerprint: input.readinessFingerprint,
        })}::jsonb`,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.jobId)
      .where('status', '=', 'running')
      .where('locked_by', '=', input.workerId)
      .returning('asset_version_id')
      .executeTakeFirst()
    if (!updated) return false
    await this.finalizeAssetVersionStatus(updated.asset_version_id)
    return true
  }

  private async tryPrepareChatUploadInline(input: {
    userId: string
    tenantId: string
    assetId: string
    assetVersionId: string
    bytes: Buffer
    mime: string
    filename: string
  }): Promise<boolean> {
    try {
      await this.assertAssetPreparationAllowed({
        tenantId: input.tenantId,
        assetVersionId: input.assetVersionId,
      })
    } catch (error) {
      if (error instanceof AssetPreparationBlockedError) return false
      throw error
    }
    const existing = await new PreparedAssetReadinessService(this.db).resolve({
      tenantId: input.tenantId,
      assetId: input.assetId,
      assetVersionId: input.assetVersionId,
      requirement: 'native_text',
    })
    if (existing.state === 'ready_reusable') return true

    const support = resolveAssetTextExtractionSupport({
      mime: input.mime,
      filename: input.filename,
    })
    if (!support.supported || input.bytes.byteLength > support.maxInputBytes) {
      return false
    }

    const startedAt = new Date()
    const timeout = Symbol('inline_timeout')
    const extraction = extractTextFromBytes({
      bytes: input.bytes,
      mime: input.mime,
      filename: input.filename,
      jobType: 'text_extract',
      presentationServiceUrl: ['ppt', 'pptx', 'pps', 'ppsx', 'potx'].includes(support.format ?? '')
        ? await audioPresentationSettingsService.getGotenbergUrl(input.tenantId) : undefined,
      payload: {
        coverage_contract: 'chat_upload_text.v1',
        requested_by: 'chat_upload_inline',
      },
    }).catch(() => null)
    const result = await Promise.race([
      extraction,
      new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 8_000)),
    ])

    if (result === timeout || !result) return false

    let promoted = false
    const prepared = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-text-write:${input.assetVersionId}`}, 0))`.execute(
        trx
      )
      const current = await new PreparedAssetReadinessService(trx).resolve({
        tenantId: input.tenantId,
        assetId: input.assetId,
        assetVersionId: input.assetVersionId,
        requirement: 'native_text',
      })
      if (current.state === 'ready_reusable') return true

      await this.recordTextExtractionAttempt(
        {
          tenant_id: input.tenantId,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          asset_processing_job_id: null,
          result,
          started_at: startedAt,
          finished_at: new Date(),
        },
        trx
      )
      if (
        result.normalizedCharCount <= 0 ||
        result.qualityState === 'failed' ||
        result.qualityState === 'completed_empty'
      ) {
        return false
      }
      await this.promoteAssetText(input.assetVersionId, result, trx)
      promoted = true
      return true
    })
    if (promoted) {
      try {
        await ensurePreparedRetrievalArrival({
          tenantId: input.tenantId,
          userId: input.userId,
          objectType: 'asset',
          objectId: input.assetId,
          assetVersionId: input.assetVersionId,
        })
      } catch {
        console.warn('[AssetService] Retrieval arrival failed after committed inline text extraction', {
          tenantId: input.tenantId,
          assetId: input.assetId,
          assetVersionId: input.assetVersionId,
        })
      }
    }
    return prepared
  }

  private async finalizeAssetVersionStatus(assetVersionId: string): Promise<void> {
    const version = await this.db
      .selectFrom('asset_versions')
      .select(['id', 'asset_id'])
      .where('id', '=', assetVersionId)
      .executeTakeFirst()

    if (!version) {
      return
    }

    const stats = await this.db
      .selectFrom('asset_processing_jobs')
      .select((eb) => [
        eb.fn.countAll<number>().as('total'),
        eb.fn
          .sum<number>(sql<number>`CASE WHEN status IN ('pending', 'running') THEN 1 ELSE 0 END`)
          .as('active_jobs'),
        eb.fn
          .sum<number>(sql<number>`CASE WHEN status IN ('failed', 'dead_letter') THEN 1 ELSE 0 END`)
          .as('failed_jobs'),
      ])
      .where('asset_version_id', '=', assetVersionId)
      .where(
        sql<boolean>`(job_type <> 'image_transform' OR payload ->> 'source' IS DISTINCT FROM ${THUMBNAIL_BACKFILL_SOURCE})`
      )
      .executeTakeFirstOrThrow()

    const activeJobs = Number(stats.active_jobs || 0)
    if (activeJobs > 0) {
      await this.db
        .updateTable('asset_versions')
        .set({
          status: 'processing',
          updated_at: new Date(),
        })
        .where('id', '=', assetVersionId)
        .execute()

      await this.db
        .updateTable('assets')
        .set({
          status: 'processing',
          updated_at: new Date(),
        })
        .where('id', '=', version.asset_id)
        .execute()
      return
    }

    const readableText = await this.db
      .selectFrom('asset_text')
      .select(['asset_version_id'])
      .where('asset_version_id', '=', assetVersionId)
      .executeTakeFirst()
    const failedJobs = Number(stats.failed_jobs || 0)
    const finalStatus: AssetVersionStatus = failedJobs > 0 && !readableText ? 'failed' : 'ready'
    const finalAssetStatus: AssetStatus = failedJobs > 0 && !readableText ? 'failed' : 'ready'

    await this.db
      .updateTable('asset_versions')
      .set({
        status: finalStatus,
        updated_at: new Date(),
      })
      .where('id', '=', assetVersionId)
      .execute()

    await this.db
      .updateTable('assets')
      .set({
        status: finalAssetStatus,
        updated_at: new Date(),
      })
      .where('id', '=', version.asset_id)
      .execute()
  }

  private async fetchAttachmentBytes(
    tenantId: string,
    payload: AttachmentIngestPayload,
    mimeHint?: string | null,
    maxBytes: number = DEFAULT_MAX_BYTES
  ): Promise<AttachmentBytesResult> {
    const boundedMaxBytes = Math.max(1, Math.min(Math.floor(maxBytes), DEFAULT_MAX_BYTES))
    if (payload.source_provider === 'google') {
      return this.fetchGoogleAttachment(tenantId, payload, boundedMaxBytes)
    }

    if (payload.source_provider === 'microsoft') {
      return this.fetchMicrosoftAttachment(tenantId, payload, mimeHint, boundedMaxBytes)
    }

    if (payload.source_provider === 'imap') {
      return this.fetchImapAttachment(tenantId, payload, boundedMaxBytes)
    }

    if (payload.source_provider === 'mail_import') {
      return this.fetchMailImportAttachment(payload, boundedMaxBytes)
    }

    throw new Error(`Unsupported source provider: ${payload.source_provider}`)
  }

  private async fetchMailImportAttachment(
    payload: AttachmentIngestPayload,
    maxBytes: number,
  ): Promise<AttachmentBytesResult> {
    const context = getDatabaseTenantContext()
    if (!context?.tenantId || !context.userId) throw new Error('MAIL_IMPORT_ATTACHMENT_OWNER_DENIED')
    // Resolve the complete owner/source chain under RLS before privileged storage access.
    const result = await sql<{
      tenant_id: string; email_message_id: string; fetch_hint: Record<string, unknown>;
      eml_object_key: string | null; eml_sha256: string | null;
      eml_size_bytes: number | string | null; eml_status: string | null;
    }>`
      SELECT message.tenant_id, message.id AS email_message_id, source.fetch_hint,
        raw.eml_object_key, raw.eml_sha256, raw.eml_size_bytes, raw.eml_status
      FROM public.email_attachment attachment
      JOIN public.email_attachment_source source ON source.email_attachment_id=attachment.id
      JOIN public.email_message message ON message.id=attachment.email_message_id
      JOIN public.integration_account account ON account.id=message.source_account_id
      JOIN public.email_message_raw raw ON raw.email_message_id=message.id
      WHERE attachment.id=${payload.email_attachment_id}::uuid
        AND attachment.tenant_id=${context.tenantId}::uuid AND attachment.user_id=${context.userId}::uuid
        AND attachment.deleted_at IS NULL AND message.deleted_at IS NULL
        AND source.tenant_id=attachment.tenant_id AND source.user_id=attachment.user_id
        AND source.source_account_id=${payload.source_account_id}::uuid AND source.source_provider='mail_import'
        AND attachment.source_account_id=source.source_account_id AND attachment.source_provider='mail_import'
        AND message.tenant_id=attachment.tenant_id AND message.user_id=attachment.user_id
        AND message.source_provider='mail_import' AND message.source_account_id=source.source_account_id
        AND account.tenant_id=message.tenant_id AND account.user_id=message.user_id
        AND account.provider='mail_import' AND account.status='active' AND account.deleted_at IS NULL
        AND raw.tenant_id=message.tenant_id
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) throw new Error('MAIL_IMPORT_ATTACHMENT_UNAVAILABLE')
    const partIndex = row.fetch_hint?.raw_eml_part
    if (typeof partIndex !== 'number' || !Number.isSafeInteger(partIndex) || partIndex < 0) {
      throw new Error('MAIL_IMPORT_ATTACHMENT_PART_INVALID')
    }
    const expectedKey = `tenant/${row.tenant_id}/mail/${row.email_message_id}/raw.eml`
    if (row.eml_status !== 'stored' || row.eml_object_key !== expectedKey ||
        !row.eml_sha256 || !/^[0-9a-f]{64}$/.test(row.eml_sha256) ||
        row.eml_size_bytes == null || !/^\d+$/.test(String(row.eml_size_bytes))) {
      throw new Error('MAIL_IMPORT_EML_UNAVAILABLE')
    }
    const { data, error } = await getSupabaseServiceClient().storage.from('assets').download(expectedKey)
    if (error || !data) throw new Error('MAIL_IMPORT_EML_DOWNLOAD_FAILED')
    const source = Buffer.from(await data.arrayBuffer())
    if (createHash('sha256').update(source).digest('hex') !== row.eml_sha256 ||
        BigInt(source.length) !== BigInt(row.eml_size_bytes)) {
      throw new Error('MAIL_IMPORT_EML_INTEGRITY_MISMATCH')
    }
    const parsed = await simpleParser(source)
    const part = parsed.attachments[partIndex]
    if (!part) throw new Error('MAIL_IMPORT_ATTACHMENT_PART_UNAVAILABLE')
    if (part.content.length === 0 || part.content.length > maxBytes) {
      throw new Error('MAIL_IMPORT_ATTACHMENT_SIZE_LIMIT')
    }
    return { bytes: part.content, mime: part.contentType || null, filename: part.filename || null }
  }

  private async fetchGoogleAttachment(
    tenantId: string,
    payload: AttachmentIngestPayload,
    maxBytes: number = DEFAULT_MAX_BYTES
  ): Promise<AttachmentBytesResult> {
    const integrationAccount = await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', payload.source_account_id)
      .executeTakeFirst()

    if (!integrationAccount) {
      throw new Error('Google integration account not found')
    }

    const token = await integrationAccountService.getValidAccessToken(
      this.toIntegrationAccountRecord(integrationAccount)
    )

    const auth = new google.auth.OAuth2()
    auth.setCredentials({ access_token: token })

    const gmail = google.gmail({ version: 'v1', auth })
    let data: string | null | undefined
    if (payload.google_embedded_part_id) {
      // Gmail stores smaller file parts directly in the message body without an attachment ID.
      const message = await gmail.users.messages.get({
        userId: 'me',
        id: payload.provider_message_id,
        format: 'full',
        fields: 'payload',
      })
      const parts = message.data.payload ? [message.data.payload] : []
      while (parts.length > 0) {
        const part = parts.pop()!
        if (part.partId === payload.google_embedded_part_id) {
          data = part.body?.data
          const attachmentId = part.body?.attachmentId
          if (!data && attachmentId) {
            const response = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: payload.provider_message_id,
              id: attachmentId,
            })
            data = response.data.data
          }
          break
        }
        parts.push(...(part.parts ?? []))
      }
    } else {
      const response = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId: payload.provider_message_id,
        id: payload.provider_attachment_id,
      })
      data = response.data.data
    }

    if (!data && payload.google_embedded_part_id) {
      throw new ImageAttachmentUnavailableError('ATTACHMENT_BYTES_UNAVAILABLE')
    }
    if (!data) {
      throw new Error('Google attachment payload is empty')
    }

    if (data.length > Math.ceil(maxBytes / 3) * 4) {
      throw new Error('Google attachment exceeds the asset size limit')
    }
    const bytes = decodeBase64Url(data)
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      throw new Error('Google attachment exceeds the asset size limit')
    }

    return {
      bytes,
      mime: null,
      filename: null,
    }
  }

  private async fetchMicrosoftAttachment(
    tenantId: string,
    payload: AttachmentIngestPayload,
    mimeHint?: string | null,
    maxBytes: number = DEFAULT_MAX_BYTES
  ): Promise<AttachmentBytesResult> {
    const integrationAccount = await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', payload.source_account_id)
      .executeTakeFirst()

    if (!integrationAccount) {
      throw new Error('Microsoft integration account not found')
    }

    const token = await integrationAccountService.getValidAccessToken(
      this.toIntegrationAccountRecord(integrationAccount)
    )

    const client = createProtectedMicrosoftMailClient({
      accessToken: token,
      tenantId: integrationAccount.tenant_id,
      messageId: payload.provider_message_id,
      attachmentId: payload.provider_attachment_id,
      maxBytes: Math.ceil(maxBytes / 3) * 4 + 1024 * 1024,
      deadlineAt: Date.now() + 30_000,
    })

    const attachment = await client
      .api(
        `/me/messages/${encodeURIComponent(payload.provider_message_id)}/attachments/${encodeURIComponent(payload.provider_attachment_id)}`
      )
      .get()

    const type = String(attachment?.['@odata.type'] || '')
      .toLowerCase()
      .replace(/^#/, '')
    const isRfc822 =
      normalizeMime(mimeHint || '') === 'message/rfc822' ||
      normalizeMime(String(attachment?.contentType || '')) === 'message/rfc822'
    if (type === 'microsoft.graph.referenceattachment') {
      throw new NonRetryableAssetIngestError(
        'MICROSOFT_ATTACHMENT_UNSUPPORTED_TYPE',
        'Microsoft reference attachment has no downloadable file bytes'
      )
    }
    if (type === 'microsoft.graph.itemattachment' || (isRfc822 && !attachment?.contentBytes)) {
      const response = (await client
        .api(
          `/me/messages/${encodeURIComponent(payload.provider_message_id)}/attachments/${encodeURIComponent(payload.provider_attachment_id)}/$value`
        )
        .responseType(ResponseType.RAW)
        .get()) as Response

      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        const message = `Microsoft raw attachment request failed (HTTP ${response.status})`
        if (response.status === 404 || response.status === 410) {
          throw new NonRetryableAssetIngestError('MICROSOFT_ATTACHMENT_RAW_UNAVAILABLE', message)
        }
        throw new Error(message)
      }

      const declaredLength = Number(response.headers.get('content-length'))
      if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
        void response.body?.cancel().catch(() => undefined)
        throw new NonRetryableAssetIngestError(
          'MICROSOFT_ATTACHMENT_TOO_LARGE',
          'Microsoft raw attachment exceeds the asset size limit'
        )
      }
      if (!response.body) {
        throw new NonRetryableAssetIngestError(
          'MICROSOFT_ATTACHMENT_CONTENT_MISSING',
          'Microsoft raw attachment body is missing'
        )
      }

      const reader = response.body.getReader()
      const chunks: Buffer[] = []
      let size = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!(value instanceof Uint8Array)) {
            throw new NonRetryableAssetIngestError(
              'MICROSOFT_ATTACHMENT_CONTENT_INVALID',
              'Microsoft raw attachment body is invalid'
            )
          }
          size += value.byteLength
          if (size > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new NonRetryableAssetIngestError(
              'MICROSOFT_ATTACHMENT_TOO_LARGE',
              'Microsoft raw attachment exceeds the asset size limit'
            )
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        reader.releaseLock()
      }
      if (size === 0) {
        throw new NonRetryableAssetIngestError(
          'MICROSOFT_ATTACHMENT_CONTENT_MISSING',
          'Microsoft raw attachment body is empty'
        )
      }
      return {
        bytes: Buffer.concat(chunks, size),
        mime: isRfc822
          ? 'message/rfc822'
          : attachment?.contentType || mimeHint || response.headers.get('content-type') || null,
        filename: attachment?.name || null,
      }
    }

    const encoded = attachment?.contentBytes
    if (typeof encoded !== 'string' || !encoded) {
      throw new NonRetryableAssetIngestError(
        'MICROSOFT_ATTACHMENT_CONTENT_MISSING',
        'Microsoft attachment contentBytes missing'
      )
    }
    if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
      throw new NonRetryableAssetIngestError(
        'MICROSOFT_ATTACHMENT_TOO_LARGE',
        'Microsoft attachment contentBytes exceeds the asset size limit'
      )
    }
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new NonRetryableAssetIngestError(
        'MICROSOFT_ATTACHMENT_CONTENT_INVALID',
        'Microsoft attachment contentBytes invalid'
      )
    }
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      throw new NonRetryableAssetIngestError(
        bytes.byteLength > maxBytes
          ? 'MICROSOFT_ATTACHMENT_TOO_LARGE'
          : 'MICROSOFT_ATTACHMENT_CONTENT_INVALID',
        'Microsoft attachment contentBytes invalid or too large'
      )
    }

    return {
      bytes,
      mime: attachment.contentType || null,
      filename: attachment.name || null,
    }
  }

  private async fetchImapAttachment(
    tenantId: string,
    payload: AttachmentIngestPayload,
    maxBytes: number = DEFAULT_MAX_BYTES
  ): Promise<AttachmentBytesResult> {
    const row = await this.db
      .selectFrom('email_attachment_source as eas')
      .innerJoin('email_attachment as ea', 'ea.id', 'eas.email_attachment_id')
      .select([
        'ea.id as email_attachment_id',
        'ea.mime_type',
        'ea.filename',
        'ea.raw as attachment_raw',
        'eas.fetch_hint',
      ])
      .where('ea.id', '=', payload.email_attachment_id)
      .executeTakeFirst()

    if (!row) {
      throw new Error('IMAP attachment source row not found')
    }

    const fetchHint = (row.fetch_hint || {}) as Record<string, any>
    const attachmentRaw = (row.attachment_raw || {}) as Record<string, any>
    const folderPath = String(fetchHint.folder_path || fetchHint.folder_source_id || '')
    const uid = Number(fetchHint.uid || attachmentRaw.uid || 0)
    const partId = String(fetchHint.part_id || payload.provider_attachment_id || '')
    if (folderPath && uid > 0 && partId) {
      const integrationAccount = await this.db
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', payload.source_account_id)
        .executeTakeFirst()

      if (!integrationAccount) {
        throw new Error('IMAP integration account not found')
      }

      const account = this.toIntegrationAccountRecord(integrationAccount)
      const imapSecret = await integrationAccountService.getImapSecret(account.id)
      const secretMeta = imapSecret.metadata || {}
      return imapMailboxService.downloadAttachmentPart({
        account,
        password: imapSecret.password,
        metadata: secretMeta,
        folderPath,
        uid,
        uidvalidity: fetchHint.uidvalidity == null ? null : String(fetchHint.uidvalidity),
        partId,
        maxBytes:
          Number.isFinite(Number(fetchHint.max_attachment_bytes)) &&
          Number(fetchHint.max_attachment_bytes) > 0
            ? Math.min(maxBytes, Number(fetchHint.max_attachment_bytes))
            : maxBytes,
      })
    }

    const base64Value =
      fetchHint.content_base64 ||
      fetchHint.base64 ||
      fetchHint.encoded_content ||
      attachmentRaw.content_base64 ||
      attachmentRaw.base64 ||
      attachmentRaw.encoded_content ||
      null

    if (!base64Value || typeof base64Value !== 'string') {
      throw new Error(
        'IMAP attachment bytes unavailable (missing folder UID/part fetch hint or embedded base64 content)'
      )
    }

    if (base64Value.length > Math.ceil(maxBytes / 3) * 4) {
      throw new Error('IMAP attachment exceeds the asset size limit')
    }
    const bytes = Buffer.from(base64Value, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      throw new Error('IMAP attachment exceeds the asset size limit')
    }

    return {
      bytes,
      mime: row.mime_type || null,
      filename: row.filename || null,
    }
  }

  private async markJobCompleted(jobId: string, workerId: string | null = null): Promise<boolean> {
    let query = this.db
      .updateTable('asset_processing_jobs')
      .set({
        status: 'completed',
        finished_at: new Date(),
        locked_at: null,
        locked_by: null,
      })
      .where('id', '=', jobId)
      .where('status', '=', 'running')
      .returning('id')

    if (workerId) {
      query = query.where('locked_by', '=', workerId)
    }

    const updated = await query.executeTakeFirst()
    return Boolean(updated?.id)
  }

  async extendProcessingJobLease(input: {
    jobId: string
    tenantId: string
    workerId: string
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('asset_processing_jobs')
      .set({ locked_at: new Date(), updated_at: new Date() })
      .where('id', '=', input.jobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('locked_by', '=', input.workerId)
      .returning('id')
      .executeTakeFirst()

    return Boolean(updated?.id)
  }

  async releaseProcessingJobForPolicy(input: {
    jobId: string
    tenantId: string
    workerId: string
    reason: string
    /** The stored text is not the final reading: the next run must not accept it as done. */
    rereadOnRelease?: boolean
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('asset_processing_jobs')
      .set({
        status: 'failed',
        // force_ocr keeps the stored local text from counting as done. reread_on_release says that this is no order to
        // read again: a finished reading of the same content may be taken over.
        ...(input.rereadOnRelease ? { payload: sql`payload || '{"force_ocr":true,"reread_on_release":true}'::jsonb` } : {}),
        not_before: new Date(),
        finished_at: new Date(),
        locked_at: null,
        locked_by: null,
        last_error: { reason: input.reason },
      })
      .where('id', '=', input.jobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('locked_by', '=', input.workerId)
      .returning('id')
      .executeTakeFirst()

    return Boolean(updated?.id)
  }

  async getProcessingJobState(input: { jobId: string; tenantId: string }): Promise<{
    status: AssetProcessingJobStatus
    not_before: Date
    last_error: unknown
    attempts: number
    max_attempts: number
  } | null> {
    const row = await this.db
      .selectFrom('asset_processing_jobs')
      .select(['status', 'not_before', 'last_error', 'attempts', 'max_attempts'])
      .where('id', '=', input.jobId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    return row ?? null
  }

  private async isOwnerCancelledProcessingJob(jobId: string, tenantId?: string): Promise<boolean> {
    let query = this.db
      .selectFrom('asset_processing_jobs')
      .select('last_error')
      .where('id', '=', jobId)
    if (tenantId) query = query.where('tenant_id', '=', tenantId)
    const row = await query.executeTakeFirst()
    return hasOwnerCancellationCode(row?.last_error)
  }

  private async enqueuePostUploadJobs(
    tenantId: string,
    assetId: string,
    assetVersionId: string,
    mime: string,
    filename?: string | null,
    options: { skipTextExtract?: boolean; chatUpload?: boolean } = {}
  ): Promise<void> {
    const source = await this.db
      .selectFrom('assets')
      .select(['work_capture_id', 'processing_authorized_at', 'no_ai_usage'])
      .where('id', '=', assetId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    if (
      !source ||
      (source.work_capture_id && (!source.processing_authorized_at || source.no_ai_usage))
    )
      return
    const jobs: Array<{
      type: AssetProcessingJobType
      priority: number
      payload: Record<string, any>
    }> = []
    let existingPreparationInProgress = false
    const textSupport = resolveAssetTextExtractionSupport({ mime, filename })

    if (mime.startsWith('image/')) {
      jobs.push({
        type: 'image_transform',
        priority: 40,
        payload: {
          variants: ['thumb_256', 'preview_1024', 'optimized_webp'],
        },
      })
    } else if (textSupport.format === 'pdf') {
      jobs.push({
        type: 'pdf_preview',
        priority: 40,
        payload: {
          variants: ['pdf_first_page_preview', 'pdf_first_page_thumb'],
        },
      })
    }

    if (!mime.startsWith('image/') || textSupport.ocrSupported) {
      const readiness = new PreparedAssetReadinessService(this.db)
      for (const job of buildAssetTextExtractionJobRequests({ mime, filename })) {
        if (options.skipTextExtract && job.type === 'text_extract') continue
        const state = await readiness.resolve({
          tenantId,
          assetId,
          assetVersionId,
          requirement: requirementForAssetJobType(job.type),
          explicitOcr: false,
        })
        if (state.state === 'in_progress') existingPreparationInProgress = true
        if (shouldEnqueuePreparedAssetWork(state)) jobs.push(options.chatUpload ? chatUploadFirst(job) : job)
      }
    }

    if (jobs.length === 0 && !existingPreparationInProgress) {
      await this.db
        .updateTable('asset_versions')
        .set({
          status: 'ready',
          updated_at: new Date(),
        })
        .where('id', '=', assetVersionId)
        .execute()

      await this.db
        .updateTable('assets')
        .set({
          status: 'ready',
          updated_at: new Date(),
        })
        .where('id', '=', assetId)
        .execute()
      return
    }

    await this.db
      .updateTable('asset_versions')
      .set({
        status: 'processing',
        updated_at: new Date(),
      })
      .where('id', '=', assetVersionId)
      .execute()

    await this.db
      .updateTable('assets')
      .set({
        status: 'processing',
        updated_at: new Date(),
      })
      .where('id', '=', assetId)
      .execute()

    for (const job of jobs) {
      await this.db
        .insertInto('asset_processing_jobs')
        .values({
          tenant_id: tenantId,
          asset_id: assetId,
          asset_version_id: assetVersionId,
          job_type: job.type,
          status: 'pending',
          priority: job.priority,
          payload: job.type === 'ocr' || job.type === 'text_extract'
            ? { ...job.payload, ...providerBudgetSourceFields(tenantId) } : job.payload,
        })
        .onConflict((oc) => oc.doNothing())
        .execute()
    }
  }

  /** Outlook archives allow 5 GiB; audio uses the workspace setting, other files the general ceiling. */
  private async uploadCeilingBytes(tenantId: string, mime: string, filename: string): Promise<number> {
    const type = normalizeMime(mime)
    const extension = extensionOf(filename)
    // Finalization detects OLM as ZIP and PST as binary; retain the archive's filename boundary.
    if (
      (extension === 'olm' && (type === 'application/x-outlook-olm' || type === 'application/zip')) ||
      (extension === 'pst' && (type === 'application/vnd.ms-outlook-pst' || type === 'application/octet-stream'))
    ) return 5_368_709_120
    if (!isAudioUploadMime(mime)) return DEFAULT_MAX_BYTES
    return (await audioPresentationSettingsService.getMaxAudioUpload(tenantId)).bytes
  }

  private validateFilePolicy(
    filename: string,
    mime: string,
    size: number,
    maxBytes: number = DEFAULT_MAX_BYTES
  ): void {
    if (!filename || filename.trim().length === 0) {
      throw new Error('filename is required')
    }

    if (!mime || mime.trim().length === 0) {
      throw new Error('mime is required')
    }

    if (!Number.isFinite(size) || size <= 0) {
      throw new Error('size must be > 0')
    }

    if (size > maxBytes) {
      throw new Error(
        isAudioUploadMime(mime)
          ? audioUploadLimitMessage(Math.floor(maxBytes / (1024 * 1024)))
          : `File exceeds max size (${maxBytes} bytes)`
      )
    }

    const normalizedMime = mime.toLowerCase()
    if (MIME_DENYLIST.has(normalizedMime)) {
      throw new Error(`File type is blocked: ${mime}`)
    }

    const ext = extensionOf(filename)
    if (ext && EXTENSION_DENYLIST.has(ext)) {
      throw new Error(`File extension is blocked: .${ext}`)
    }
  }

  private buildStoragePath(
    tenantId: string,
    assetId: string,
    version: number,
    filename: string
  ): string {
    return `tenant/${tenantId}/asset/${assetId}/v/${version}/${filename}`
  }

  private async replaceEntityLinks(
    assetId: string,
    links: EntityLinkInput[],
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<void> {
    await executor.deleteFrom('asset_entity_links').where('asset_id', '=', assetId).execute()

    for (const link of links) {
      if (!link.entity_type || !link.entity_id) continue

      await executor
        .insertInto('asset_entity_links')
        .values({
          asset_id: assetId,
          entity_type: link.entity_type,
          entity_id: link.entity_id,
        })
        .onConflict((oc) => oc.columns(['asset_id', 'entity_type', 'entity_id']).doNothing())
        .execute()
    }
  }

  private async addEntityLink(
    assetId: string,
    link: EntityLinkInput,
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<boolean> {
    const result = await executor
      .insertInto('asset_entity_links')
      .values({
        id: randomUUID(),
        asset_id: assetId,
        entity_type: link.entity_type,
        entity_id: link.entity_id,
        created_at: new Date(),
      })
      .onConflict((oc) => oc.columns(['asset_id', 'entity_type', 'entity_id']).doNothing())
      .executeTakeFirst()
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0
  }

  private async addEntityLinks(assetId: string, links: EntityLinkInput[]): Promise<void> {
    for (const link of links) {
      if (!link.entity_type || !link.entity_id) continue

      await this.db
        .insertInto('asset_entity_links')
        .values({
          asset_id: assetId,
          entity_type: link.entity_type,
          entity_id: link.entity_id,
        })
        .onConflict((oc) => oc.columns(['asset_id', 'entity_type', 'entity_id']).doNothing())
        .execute()
    }
  }

  private async insertAuditLog(
    input: {
      tenant_id: string
      asset_id: string
      asset_version_id: string | null
      action: AssetAuditAction
      actor_id: string | null
      actor_type: ActorType
      created_at?: RawBuilder<Date>
      metadata: Record<string, any> | null
    },
    executor: Kysely<Database> | Transaction<Database> = this.db
  ): Promise<void> {
    await executor
      .insertInto('asset_audit_log')
      .values({
        tenant_id: input.tenant_id,
        asset_id: input.asset_id,
        asset_version_id: input.asset_version_id,
        action: input.action,
        actor_id: input.actor_id,
        actor_type: input.actor_type,
        metadata: input.metadata,
        ...(input.created_at ? { created_at: input.created_at } : {}),
      } as AssetAuditLogTable)
      .execute()
  }

  private async getDeletedMailSourcesByAssetIds(
    tenantId: string,
    assetIds: string[],
    access?: PreparedObjectMailboxAccess
  ): Promise<Map<string, Array<{
    email_message_id: string
    mailbox_account_id: string
    subject: string | null
    deleted_at: string
  }>>> {
    const result = new Map<string, Array<{
      email_message_id: string
      mailbox_account_id: string
      subject: string | null
      deleted_at: string
    }>>()
    const actor = access?.mailboxOwnerUserId
    if (!assetIds.length || access?.tenantId !== tenantId || !actor || !access.hasActiveMailbox) return result
    // The retained mailbox id survives source purge. Reuse the same live owner/grant predicate
    // as attachment reads, including owner-only DAM access for paused/error mailboxes.
    const rows = await sql<{
      asset_id: string
      email_message_id: string
      mailbox_account_id: string
      subject: string | null
      deleted_at: string
    }>`
      SELECT asset.id AS asset_id,
             source.value ->> 'email_message_id' AS email_message_id,
             source.value ->> 'mailbox_account_id' AS mailbox_account_id,
             source.value ->> 'subject' AS subject,
             source.value ->> 'deleted_at' AS deleted_at
      FROM public.assets asset
      CROSS JOIN LATERAL jsonb_array_elements(asset.deleted_mail_sources) source(value)
      JOIN public.integration_account source_mailbox
        ON source_mailbox.id::text = source.value ->> 'mailbox_account_id'
       AND source_mailbox.tenant_id = asset.tenant_id
      WHERE asset.tenant_id = ${tenantId}::uuid
        AND asset.id IN (${sql.join(assetIds.map((id) => sql`${id}::uuid`))})
        AND asset.deleted_at IS NULL
        AND ${mailboxReadAccountPredicate('source_mailbox', actor, access.allowReadGrants)}
      ORDER BY asset.id, source.value ->> 'deleted_at', source.value ->> 'email_message_id'
    `.execute(this.db)
    for (const { asset_id, ...source } of rows.rows) {
      const sources = result.get(asset_id) || []
      sources.push(source)
      result.set(asset_id, sources)
    }
    return result
  }

  private async getTagsByAssetIds(
    assetIds: string[]
  ): Promise<Map<string, Array<{ id: string; name: string }>>> {
    const map = new Map<string, Array<{ id: string; name: string }>>()
    if (assetIds.length === 0) return map

    const rows = await this.db
      .selectFrom('asset_tag_map as atm')
      .innerJoin('asset_tags as at', 'at.id', 'atm.tag_id')
      .select(['atm.asset_id', 'at.id as tag_id', 'at.name'])
      .where('atm.asset_id', 'in', assetIds)
      .where('at.deleted_at', 'is', null)
      .execute()

    for (const row of rows) {
      const list = map.get(row.asset_id) || []
      list.push({ id: row.tag_id, name: row.name })
      map.set(row.asset_id, list)
    }

    return map
  }

  private async getFoldersByAssetIds(
    assetIds: string[]
  ): Promise<Map<string, Array<{ id: string; name: string }>>> {
    const map = new Map<string, Array<{ id: string; name: string }>>()
    if (assetIds.length === 0) return map

    const rows = await this.db
      .selectFrom('asset_folder_map as afm')
      .innerJoin('asset_folders as af', 'af.id', 'afm.folder_id')
      .select(['afm.asset_id', 'af.id as folder_id', 'af.name'])
      .where('afm.asset_id', 'in', assetIds)
      .where('af.deleted_at', 'is', null)
      .execute()

    for (const row of rows) {
      const list = map.get(row.asset_id) || []
      list.push({ id: row.folder_id, name: row.name })
      map.set(row.asset_id, list)
    }

    return map
  }

  private async withEntityLinkLabels(
    tenantId: string,
    links: Array<{ entity_type: string; entity_id: string }>
  ): Promise<Array<{ entity_type: string; entity_id: string; label?: string | null }>> {
    if (!links.some((l) => (LINKABLE_ASSET_ENTITY_TYPES as readonly string[]).includes(l.entity_type))) return links
    const labels = await this.entityLinkLabels(tenantId, links)
    return links.map((l) =>
      (LINKABLE_ASSET_ENTITY_TYPES as readonly string[]).includes(l.entity_type)
        ? { ...l, label: labels.get(`${l.entity_type}:${l.entity_id}`) ?? null }
        : l
    )
  }

  private async getLinksByAssetIds(
    assetIds: string[]
  ): Promise<Map<string, Array<{ entity_type: string; entity_id: string }>>> {
    const map = new Map<string, Array<{ entity_type: string; entity_id: string }>>()
    if (assetIds.length === 0) return map

    const rows = await this.db
      .selectFrom('asset_entity_links')
      .select(['asset_id', 'entity_type', 'entity_id'])
      .where('asset_id', 'in', assetIds)
      .execute()

    for (const row of rows) {
      const list = map.get(row.asset_id) || []
      list.push({ entity_type: row.entity_type, entity_id: row.entity_id })
      map.set(row.asset_id, list)
    }

    return map
  }

  private async getCurrentVersionsByAsset(
    assets: Array<{ id: string; current_version: number }>
  ): Promise<Map<string, any>> {
    const map = new Map<string, any>()
    if (assets.length === 0) return map

    const rows = await this.db
      .selectFrom('asset_versions')
      .select([
        'asset_id',
        'id',
        'version_number',
        'metadata',
        'filename',
        'mime',
        'size_bytes',
        'checksum',
        'status',
        'created_at',
      ])
      .where(
        'asset_id',
        'in',
        assets.map((a) => a.id)
      )
      .where('deleted_at', 'is', null)
      .execute()

    const index = new Map<string, number>(assets.map((a) => [a.id, a.current_version]))
    for (const row of rows) {
      const currentVersion = index.get(row.asset_id)
      if (currentVersion === row.version_number) {
        map.set(row.asset_id, row)
      }
    }

    return map
  }

  private async getAssetVersionForFinalize(
    tenantId: string,
    assetId: string,
    assetVersionId: string,
    mailboxAccess?: PreparedObjectMailboxAccess
  ): Promise<{
    asset: {
      id: string
      tenant_id: string
      mime: string
      work_capture_id: string | null
      current_version: number
    }
    version: {
      id: string
      status: AssetVersionStatus
      mime: string
      filename: string
      version_number: number
      storage_bucket: string
      storage_path: string
    }
  } | null> {
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
      .select([
        'a.id as asset_id',
        'a.tenant_id as tenant_id',
        'a.mime as asset_mime',
        'a.work_capture_id',
        'a.current_version',
        'av.id as version_id',
        'av.status as version_status',
        'av.mime as version_mime',
        'av.filename as version_filename',
        'av.version_number as version_number',
        'av.storage_bucket as storage_bucket',
        'av.storage_path as storage_path',
      ])
      .where('a.id', '=', assetId)
      .where('a.tenant_id', '=', tenantId)
      .where('a.deleted_at', 'is', null)
      .where('av.id', '=', assetVersionId)
      .where('av.deleted_at', 'is', null)
      .$call(this.scopeAssetLookup('a', mailboxAccess))
      .executeTakeFirst()

    if (!row) return null

    return {
      asset: {
        id: row.asset_id,
        work_capture_id: row.work_capture_id,
        current_version: row.current_version,
        tenant_id: row.tenant_id,
        mime: row.asset_mime,
      },
      version: {
        id: row.version_id,
        status: row.version_status,
        mime: row.version_mime,
        filename: row.version_filename,
        version_number: row.version_number,
        storage_bucket: row.storage_bucket,
        storage_path: row.storage_path,
      },
    }
  }

  private async findBySource(
    tenantId: string,
    source: AssetSourceInput
  ): Promise<GeneratedAssetLookupResult | null> {
    let query = this.db
      .selectFrom('asset_sources as asrc')
      .innerJoin('assets as a', 'a.id', 'asrc.asset_id')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select([
        'a.id as asset_id',
        'av.id as asset_version_id',
        'av.version_number as version_number',
        'av.storage_path as storage_path',
        'av.status as version_status',
      ])
      .where('a.deleted_at', 'is', null)
      .where('a.work_capture_id', 'is', null)
      .where('a.tenant_id', '=', tenantId)
      .where('av.deleted_at', 'is', null)
      .where('asrc.source_provider', '=', source.source_provider)
      .where('asrc.source_object_id', '=', source.source_object_id)

    if (source.source_account_id) {
      query = query.where('asrc.source_account_id', '=', source.source_account_id)
    } else {
      query = query.where('asrc.source_account_id', 'is', null)
    }

    const row = await query.executeTakeFirst()
    if (!row) return null

    return {
      asset_id: row.asset_id,
      asset_version_id: row.asset_version_id,
      version_number: row.version_number,
      storage_path: row.storage_path,
      version_status: row.version_status,
    }
  }

  private async ensureBucketExists(): Promise<void> {
    if (this.bucketEnsured) return

    const supabase = getSupabaseServiceClient()
    const { data, error } = await supabase.storage.listBuckets()

    if (error) {
      throw new Error(`Failed to list storage buckets: ${error.message}`)
    }

    const exists = (data || []).some((bucket) => bucket.name === ASSET_BUCKET)
    if (!exists) {
      // No `fileSizeLimit`: a bucket limit would be a second, invisible ceiling below the
      // workspace's audio upload setting. The storage service's own limit is the technical one.
      const { error: createError } = await supabase.storage.createBucket(ASSET_BUCKET, {
        public: false,
      })

      if (
        createError &&
        !String(createError.message || '')
          .toLowerCase()
          .includes('already exists')
      ) {
        throw new Error(`Failed to create assets bucket: ${createError.message}`)
      }
    }

    this.bucketEnsured = true
  }

  private toIntegrationAccountRecord(row: any): IntegrationAccountRecord {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      provider: row.provider,
      account_email: row.account_email || null,
      account_label: row.account_label,
      provider_account_id: row.provider_account_id,
      provider_tenant_id: row.provider_tenant_id || null,
      oauth_client_config_id: row.oauth_client_config_id || null,
      is_primary: Boolean(row.is_primary),
      status: row.status,
      enabled_products: row.enabled_products || {},
      capabilities: row.capabilities || {},
      delta_cursor: row.delta_cursor || {},
      last_full_sync_at: row.last_full_sync_at || null,
      last_delta_sync_at: row.last_delta_sync_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }
}

export const assetService = new AssetService()

/** Server-only chat entry point. Tenant/user come from the authenticated run, never tool arguments. */
export async function readAssetNowForChat(input: ReadAssetNowForChatInput): Promise<ChatAssetReading> {
  try { return await assetService.readAssetNowForChat(input) }
  catch (error) {
    if (error instanceof ChatAssetReadingError) throw error
    if (input.signal.aborted) throw new ChatAssetReadingError('ABORTED', 'Chat reading was aborted.')
    if (error instanceof OperationError || error instanceof AssetNotFoundError || error instanceof AssetPreparationBlockedError) {
      throw new ChatAssetReadingError('ACCESS_DENIED', 'The exact file version is not available for AI reading.')
    }
    throw new ChatAssetReadingError('FAILED', error instanceof Error ? error.message : 'File reading failed.')
  }
}
