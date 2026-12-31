import { createHash, randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { inflateSync } from 'node:zlib'
import { PDFDict, PDFName, PDFParser, PDFRawStream, type PDFRef, type PDFStream } from '@cantoo/pdf-lib'
import type { FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { AssetService, PersistedVersionReadLimitError } from '../../services/AssetService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readXlsxRows, resolveAssetTextExtractionSupport } from '../../services/assetTextExtraction'
import { readCsvTable } from './csvTable'
import { WorkspaceDocumentReadGateway } from '../../services/read-adapters/WorkspaceDocumentReadGateway'
import { TenantAccessError, TenantAccessService } from '../../services/TenantAccessService'
import { PUBLIC_ID_ALPHABET, PUBLIC_ID_BODY_LENGTH } from '../public-id'
import { canonicalArtifactService } from '../service'
import { ArtifactError } from '../types'

type Sheet = { name: string; rows: string[][] }

export const playgroundDocumentInputBytes = 4 * 1024 * 1024
export const playgroundDocumentExpandedBytes = 16 * 1024 * 1024
const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
// The text reader's format detection, so a CSV stored as Excel or octet-stream is still a table.
const tableFormat = (file: { mime: string; filename?: string | null }) => resolveAssetTextExtractionSupport(file).format
type Accepts = readonly string[] | ((file: { mime: string; filename?: string | null }) => boolean)
const accepted = (accepts: Accepts, file: { mime: string; filename?: string | null }) =>
  typeof accepts === 'function' ? accepts(file) : accepts.includes(file.mime)
const isTable: Accepts = (file) => ['csv', 'tsv', 'xlsx'].includes(tableFormat(file) ?? '')
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const assetPattern = new RegExp(`^(?:asset:)?(${uuid})(?:@(${uuid}))?$`, 'i')
const artifactPattern = new RegExp(`^(?:artifact:)?(art_[${PUBLIC_ID_ALPHABET}]{${PUBLIC_ID_BODY_LENGTH}})$`)

const refusals = {
  DOCUMENT_UNAVAILABLE: 'The exact document version is unavailable for AI reading in this scope.',
  DOCUMENT_FORMAT_UNSUPPORTED: 'This document format is unavailable in the document proof. Use the ordinary document reader.',
  DOCUMENT_SIZE_UNVERIFIED: 'The exact stored file size could not be verified.',
  DOCUMENT_INPUT_BYTES_EXCEEDED: 'The document proof accepts at most 4 MiB of stored bytes. Use the ordinary document reader for this file.',
  DOCUMENT_EXPANDED_BYTES_EXCEEDED: 'The document proof accepts at most 16 MiB after decompression. Use the ordinary document reader for this file.',
  DOCUMENT_EXPANSION_UNVERIFIED: 'This file could not be safely expanded within the document proof. Use the ordinary document reader.',
} as const

export class PlaygroundDocumentReadError extends Error {
  constructor(readonly code: keyof typeof refusals) {
    super(refusals[code])
  }
}

export type DocumentAccess = Pick<FastifyRequest, 'tenantId'> & { user?: { id: string } }
type VersionReader = AssetService['readPersistedVersion']
export type PlaygroundDocumentReadOptions = { db?: Kysely<Database>; readVersion?: VersionReader }
type DocumentRef = { assetRef: string; versionId?: string }

type ZipEntry = { fileName: string; uncompressedSize: number }
type ZipFile = {
  on(event: 'entry', listener: (entry: ZipEntry) => void): void
  once(event: 'end', listener: () => void): void
  on(event: 'error', listener: (error: Error) => void): void
  readEntry(): void
  openReadStream(entry: ZipEntry, callback: (error: Error | null, stream: Readable) => void): void
  close(): void
}

async function checkZipExpansion(bytes: Buffer, signal: AbortSignal) {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    const yauzl = require('yauzl') as {
      fromBuffer(input: Buffer, options: { lazyEntries: true; validateEntrySizes: true; strictFileNames: true },
        callback: (error: Error | null, file: ZipFile) => void): void
    }
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, file) => error ? reject(error) : resolve(file))
  })
  let stream: Readable | undefined
  let onAbort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      let expanded = 0
      const seen = new Set<string>()
      zip.on('error', reject)
      zip.once('end', resolve)
      zip.on('entry', entry => {
        if (signal.aborted) { reject(signal.reason); return }
        if (seen.has(entry.fileName)) { reject(new Error('Duplicate ZIP entry.')); return }
        seen.add(entry.fileName)
        if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > playgroundDocumentExpandedBytes - expanded) {
          reject(new PlaygroundDocumentReadError('DOCUMENT_EXPANDED_BYTES_EXCEEDED'))
          return
        }
        // Verify actual expansion as well as the directory's declared size.
        zip.openReadStream(entry, (error, opened) => {
          if (error) { reject(error); return }
          stream = opened
          if (signal.aborted) { opened.destroy(); reject(signal.reason); return }
          opened.once('error', reject)
          opened.on('data', (chunk: Buffer) => {
            expanded += chunk.byteLength
            if (expanded > playgroundDocumentExpandedBytes) {
              reject(new PlaygroundDocumentReadError('DOCUMENT_EXPANDED_BYTES_EXCEEDED'))
              opened.destroy()
            }
          })
          opened.once('end', () => { stream = undefined; zip.readEntry() })
        })
      })
      onAbort = () => { stream?.destroy(); reject(signal.reason) }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      else zip.readEntry()
    })
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    stream?.destroy()
    zip.close()
  }
}

async function checkPdfExpansion(bytes: Buffer, signal: AbortSignal) {
  let expanded = bytes.byteLength
  let refusal: PlaygroundDocumentReadError | undefined
  // Check each raw stream as the existing parser reads it, before it can decode object/xref streams.
  class BoundedPdfParser extends PDFParser {
    protected parseDictOrStream(ref?: PDFRef): PDFDict | PDFStream {
      signal.throwIfAborted()
      const stream = super.parseDictOrStream(ref)
      if (!(stream instanceof PDFRawStream)) return stream
      if (stream.dict.has(PDFName.of('F'))) {
        throw refusal = new PlaygroundDocumentReadError('DOCUMENT_EXPANSION_UNVERIFIED')
      }
      const filter = stream.dict.get(PDFName.of('Filter'))
      if (!filter) return stream
      if (!(filter instanceof PDFName) || filter.decodeText() !== 'FlateDecode' || stream.dict.has(PDFName.of('DecodeParms'))) {
        throw refusal = new PlaygroundDocumentReadError('DOCUMENT_EXPANSION_UNVERIFIED')
      }
      const contents = stream.getContents()
      const remaining = playgroundDocumentExpandedBytes - expanded + contents.byteLength
      try {
        expanded += inflateSync(contents, { maxOutputLength: remaining }).byteLength - contents.byteLength
      } catch (error) {
        const tooLarge = (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
        throw refusal = new PlaygroundDocumentReadError(tooLarge ? 'DOCUMENT_EXPANDED_BYTES_EXCEEDED' : 'DOCUMENT_EXPANSION_UNVERIFIED')
      }
      return stream
    }
  }
  try {
    const context = await new BoundedPdfParser(bytes, 100, true).parseDocument()
    if (context.trailerInfo.Encrypt) throw new PlaygroundDocumentReadError('DOCUMENT_EXPANSION_UNVERIFIED')
  } catch (error) {
    throw refusal ?? error
  }
}

async function checkDocumentExpansion(bytes: Buffer, mime: string, signal: AbortSignal) {
  try {
    if (mime.startsWith('application/vnd.openxmlformats-officedocument.')) await checkZipExpansion(bytes, signal)
    else if (mime === 'application/pdf') await checkPdfExpansion(bytes, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof PlaygroundDocumentReadError) throw error
    throw new PlaygroundDocumentReadError('DOCUMENT_EXPANSION_UNVERIFIED')
  }
}

export function createPlaygroundDocumentReader(request: DocumentAccess, options: PlaygroundDocumentReadOptions = {}) {
  if (!request.tenantId || !request.user?.id) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
  const tenantId: string = request.tenantId
  const userId: string = request.user.id
  const db = options.db ?? getDatabase()
  const access = new TenantAccessService({ db })
  const gateway = new WorkspaceDocumentReadGateway(db)
  async function withAuthorizedVersion<T>(
    target: DocumentRef, mimes: Accepts, signal: AbortSignal,
    use: (version: NonNullable<Awaited<ReturnType<WorkspaceDocumentReadGateway['resolveOwnedDocumentVersion']>>>, digest: string | null) => Promise<T>,
  ) {
    const asset = assetPattern.exec(target.assetRef)
    const artifact = artifactPattern.exec(target.assetRef)
    if (!asset && !artifact) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
    signal.throwIfAborted()
    const principal = await access.resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
      .catch(error => {
        if (error instanceof TenantAccessError) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
        throw error
      })
    const member = principal.memberships.find(entry => entry.tenant_id === tenantId)
    if (!member) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
    return runWithDatabaseTenantContext({
      tenantId, userId, tenantRole: member.role === 'platform_admin' ? 'user' : member.role, isPlatformAdmin: false,
    }, async () => {
      signal.throwIfAborted()
      let versionId = target.versionId ?? asset?.[2]
      if (asset?.[2] && target.versionId && asset[2] !== target.versionId) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
      let digest: string | null = null
      if (artifact) {
        const value = await canonicalArtifactService.resolve(artifact[1], { tenant_id: tenantId, owner_user_id: userId })
          .catch(error => {
            if (error instanceof ArtifactError && error.code === 'REFERENCE_NOT_ACCESSIBLE')
              throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
            throw error
          })
        const outputs = value.current_revision.outputs.filter(output => output.state === 'ready' && output.mime &&
          accepted(mimes, { mime: output.mime }) && (!versionId || versionId === output.asset_version_id))
        const output = outputs[0]
        if (outputs.length !== 1 || !output?.asset_version_id || !output.byte_sha256)
          throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
        versionId = output.asset_version_id
        digest = output.byte_sha256
      }
      const version = await gateway.resolveOwnedDocumentVersion({ tenantId, userId, assetId: asset?.[1], assetVersionId: versionId, signal })
      if (!version) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
      if (!accepted(mimes, version)) throw new PlaygroundDocumentReadError('DOCUMENT_FORMAT_UNSUPPORTED')
      return use(version, digest)
    })
  }
  return {
    async authorize(target: DocumentRef, mimes: Accepts, signal: AbortSignal) {
      await withAuthorizedVersion(target, mimes, signal, async () => {})
    },
    read(target: DocumentRef, mimes: Accepts, signal: AbortSignal) {
      return withAuthorizedVersion(target, mimes, signal, async (version, digest) => {
        const size = Number(version.sizeBytes)
        if (!Number.isSafeInteger(size) || size <= 0) throw new PlaygroundDocumentReadError('DOCUMENT_SIZE_UNVERIFIED')
        if (size > playgroundDocumentInputBytes) throw new PlaygroundDocumentReadError('DOCUMENT_INPUT_BYTES_EXCEEDED')
        const input = { tenantId, assetVersionId: version.assetVersionId, maxBytes: playgroundDocumentInputBytes, expectedBytes: size, signal }
        try {
          const persisted = options.readVersion ? await options.readVersion(input) : await new AssetService(db).readPersistedVersion(input)
          signal.throwIfAborted()
          if (!persisted) throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
          if (persisted.bytes.byteLength > playgroundDocumentInputBytes) throw new PlaygroundDocumentReadError('DOCUMENT_INPUT_BYTES_EXCEEDED')
          if (persisted.bytes.byteLength !== size) throw new PlaygroundDocumentReadError('DOCUMENT_SIZE_UNVERIFIED')
          if (digest && createHash('sha256').update(persisted.bytes).digest('hex') !== digest) {
            throw new PlaygroundDocumentReadError('DOCUMENT_UNAVAILABLE')
          }
          // An XLSX stored under a generic type is still a ZIP and gets the same expansion check.
          await checkDocumentExpansion(persisted.bytes, tableFormat(version) === 'xlsx' ? xlsxMime : version.mime, signal)
          return { ...version, bytes: persisted.bytes }
        } catch (error) {
          if (error instanceof PersistedVersionReadLimitError) throw new PlaygroundDocumentReadError('DOCUMENT_INPUT_BYTES_EXCEEDED')
          throw error
        }
      })
    },
  }
}

export async function readPlaygroundDocument(request: DocumentAccess, assetRef: string, mimes: Accepts = isTable, signal?: AbortSignal) {
  return createPlaygroundDocumentReader(request).read({ assetRef }, mimes, signal ?? new AbortController().signal)
}

/** A table handle lives only for one authenticated Playground run. */
export function createPlaygroundTableService(request: DocumentAccess, options?: PlaygroundDocumentReadOptions) {
  const reader = createPlaygroundDocumentReader(request, options)
  const tables = new Map<string, { target: DocumentRef; sheets: Sheet[]; complete: boolean; limitations: string[] }>()
  return async (name: string, value: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('TABLE_INVALID_ARGUMENTS')
    const args = value as Record<string, unknown>
    if (name === 'table.open') {
      if (typeof args.assetRef !== 'string') throw new Error('TABLE_ASSET_REF_REQUIRED')
      const asset = await reader.read({ assetRef: args.assetRef }, isTable, signal)
      signal.throwIfAborted()
      let table: { sheets: Sheet[]; complete: boolean; limitations: string[] }
      const format = tableFormat(asset)
      // Dates read as dates; every other number stays raw so that a program can calculate with it.
      if (format === 'xlsx') table = await readXlsxRows(asset.bytes, { readableDates: true })
      else {
        const { rows, limitations } = readCsvTable(asset.bytes, format === 'tsv' ? 'tsv' : 'csv')
        table = { sheets: [{ name: 'Sheet1', rows }], complete: true, limitations }
      }
      signal.throwIfAborted()
      const target = { assetRef: args.assetRef, versionId: asset.assetVersionId }
      await reader.authorize(target, isTable, signal)
      const tableId = randomUUID()
      tables.set(tableId, { ...table, target })
      return { tableId, assetVersionId: asset.assetVersionId, sheets: table.sheets.map(sheet => ({ name: sheet.name, rows: sheet.rows.length, cols: sheet.rows.reduce((max, row) => Math.max(max, row.length), 0) })), complete: table.complete, coverage: { complete: table.complete, limitations: table.limitations } }
    }
    if (name !== 'table.rows' || typeof args.tableId !== 'string') throw new Error('TABLE_INVALID_ARGUMENTS')
    const table = tables.get(args.tableId)
    if (!table) throw new Error('TABLE_HANDLE_NOT_FOUND')
    await reader.authorize(table.target, isTable, signal)
    const sheet = table.sheets.find(item => item.name === args.sheet)
    if (!sheet) throw new Error('TABLE_SHEET_NOT_FOUND')
    const fromValue = args.from ?? 0
    const from = typeof fromValue === 'string' && /^\d+$/.test(fromValue) ? Number(fromValue) : fromValue
    const limit = args.limit ?? 100
    if (!Number.isSafeInteger(from) || (from as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1) throw new Error('TABLE_PAGE_INVALID')
    const rows = sheet.rows.slice(from as number, (from as number) + Math.min(limit as number, 100))
    const next = (from as number) + rows.length
    const nextCursor = next < sheet.rows.length ? String(next) : null
    return { rows, nextCursor, complete: nextCursor === null && table.complete, coverage: { complete: table.complete, limitations: table.limitations } }
  }
}
