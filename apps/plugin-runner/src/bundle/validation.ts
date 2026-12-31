import { createHash } from 'node:crypto'

import {
  PluginManifestSchema,
  isSafeBundleRelativePath,
  validatePluginManifestForActivation,
  type PluginManifest,
} from '@sara/plugin-contracts'

import type {
  ArchiveEntry,
  BundleImportLimits,
  BundleRejectionCode,
  BundleStagePort,
  ExtractedBundleEntry,
} from './types'

export class BundleValidationError extends Error {
  constructor(
    readonly code: BundleRejectionCode,
    message: string
  ) {
    super(message)
    this.name = 'BundleValidationError'
  }
}

const fail = (code: BundleRejectionCode, message: string): never => {
  throw new BundleValidationError(code, message)
}

const positiveSafeInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

export const assertLimits = (limits: BundleImportLimits): void => {
  if (
    !positiveSafeInteger(limits.maximumArchiveBytes) ||
    !positiveSafeInteger(limits.maximumEntries) ||
    !positiveSafeInteger(limits.maximumPathBytes) ||
    !positiveSafeInteger(limits.maximumFileBytes) ||
    !positiveSafeInteger(limits.maximumExpandedBytes) ||
    !Number.isFinite(limits.maximumCompressionRatio) ||
    limits.maximumCompressionRatio < 1 ||
    !positiveSafeInteger(limits.maximumManifestBytes)
  ) {
    throw new RangeError('Bundle import limits must be finite positive values.')
  }
}

export const validateArchivePath = (value: string, maximumPathBytes: number): string => {
  const containsControl = [...value].some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint !== undefined && (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f))
  })
  if (
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > maximumPathBytes ||
    !isSafeBundleRelativePath(value) ||
    containsControl
  ) {
    return fail('ARCHIVE_PATH_INVALID', 'Archive entry path is not a safe relative path.')
  }
  const segments = value.split('/')
  if (
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..') ||
    segments.some((segment) => segment.toLowerCase() === 'node_modules')
  ) {
    return fail('ARCHIVE_PATH_INVALID', 'Archive entry path contains a forbidden segment.')
  }
  return segments.join('/')
}

export const parseAndValidateManifest = (bytes: Uint8Array): PluginManifest => {
  let manifest: unknown
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return fail('MANIFEST_INVALID', 'manifest.json must be valid UTF-8 JSON.')
  }
  const schema = PluginManifestSchema.safeParse(manifest)
  const activation = validatePluginManifestForActivation(manifest)
  if (!schema.success || !activation.success) {
    return fail('MANIFEST_INVALID', 'manifest.json is not activation eligible.')
  }
  return activation.data
}

export const collectManifestFileBindings = (manifest: PluginManifest): readonly string[] => {
  const paths = new Set<string>([manifest.backend.entrypoint])
  for (const surface of manifest.ui.surfaces) paths.add(surface.entrypoint)
  for (const path of Object.values(manifest.ui.translations)) paths.add(path)
  for (const migration of manifest.storage.migrations) paths.add(migration.path)
  return [...paths]
}

export const assertManifestFiles = (
  manifest: PluginManifest,
  files: ReadonlyMap<string, { readonly sha256: string | null }>
): void => {
  for (const path of collectManifestFileBindings(manifest)) {
    if (!files.has(path)) {
      fail('DECLARED_FILE_MISSING', `Manifest-declared file is missing: ${path}`)
    }
  }
  for (const migration of manifest.storage.migrations) {
    if (files.get(migration.path)?.sha256 !== migration.sha256) {
      fail('INTEGRITY_ATTESTATION_INVALID', `Migration checksum does not match: ${migration.path}`)
    }
  }
}

export const assertTotalCompressionRatio = (
  expandedBytes: number,
  archiveBytes: number,
  maximumCompressionRatio: number
): void => {
  if (expandedBytes / Math.max(1, archiveBytes) > maximumCompressionRatio) {
    fail('ARCHIVE_LIMIT_EXCEEDED', 'Archive exceeds its total compression ratio limit.')
  }
}

const streamFile = async (
  entry: ArchiveEntry,
  stage: BundleStagePort,
  capture: boolean,
  captureLimit: number
): Promise<{ readonly extracted: ExtractedBundleEntry; readonly captured: Uint8Array | null }> => {
  const hash = createHash('sha256')
  let bytes = 0
  const captured: Buffer[] = []
  const content = (async function* (): AsyncGenerator<Uint8Array> {
    for await (const rawChunk of entry.open()) {
      const chunk = Buffer.from(rawChunk)
      bytes += chunk.byteLength
      if (bytes > entry.size) fail('ARCHIVE_ENTRY_INVALID', 'Archive entry exceeds declared size.')
      hash.update(chunk)
      if (capture) {
        if (bytes > captureLimit) fail('ARCHIVE_LIMIT_EXCEEDED', 'Manifest exceeds its size limit.')
        captured.push(chunk)
      }
      yield chunk
    }
  })()
  const written = await stage.writeFile({ path: entry.path, expectedBytes: entry.size, content })
  if (bytes !== entry.size || written.bytes !== entry.size) {
    return fail('ARCHIVE_ENTRY_INVALID', 'Archive entry size does not match its header.')
  }
  const sha256 = hash.digest('hex')
  if (written.sha256 !== sha256) {
    return fail('STAGE_CHANGED', 'Bundle store wrote bytes that differ from the archive entry.')
  }
  return {
    extracted: { path: entry.path, type: 'file', size: bytes, sha256 },
    captured: capture ? Buffer.concat(captured) : null,
  }
}

export interface ExtractionResult {
  readonly entries: readonly ExtractedBundleEntry[]
  readonly manifest: PluginManifest
  readonly manifestSha256: string
}

export const validateAndExtract = async (
  sourceEntries: AsyncIterable<ArchiveEntry>,
  stage: BundleStagePort,
  limits: BundleImportLimits
): Promise<ExtractionResult> => {
  const paths = new Set<string>()
  const entryTypes = new Map<string, ArchiveEntry['type']>()
  const extracted: ExtractedBundleEntry[] = []
  let entryCount = 0
  let expandedBytes = 0
  let manifestBytes: Uint8Array | null = null

  for await (const rawEntry of sourceEntries) {
    entryCount += 1
    if (entryCount > limits.maximumEntries) {
      return fail('ARCHIVE_LIMIT_EXCEEDED', 'Archive contains too many entries.')
    }
    const path = validateArchivePath(rawEntry.path, limits.maximumPathBytes)
    if (paths.has(path)) return fail('ARCHIVE_PATH_DUPLICATE', 'Archive contains duplicate paths.')
    const segments = path.split('/')
    const hasFileAncestor = segments
      .slice(0, -1)
      .some((_segment, index) => entryTypes.get(segments.slice(0, index + 1).join('/')) === 'file')
    const shadowsExistingChild =
      rawEntry.type === 'file' && [...paths].some((existing) => existing.startsWith(`${path}/`))
    if (hasFileAncestor || shadowsExistingChild) {
      return fail('ARCHIVE_PATH_DUPLICATE', 'Archive contains conflicting path hierarchies.')
    }
    paths.add(path)
    entryTypes.set(path, rawEntry.type)
    const entry: ArchiveEntry = {
      path,
      type: rawEntry.type,
      size: rawEntry.size,
      compressedSize: rawEntry.compressedSize,
      open: () => rawEntry.open(),
    }
    if (entry.type !== 'file' && entry.type !== 'directory') {
      return fail('ARCHIVE_ENTRY_INVALID', 'Archive links and special entries are forbidden.')
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      return fail('ARCHIVE_ENTRY_INVALID', 'Archive entry size is invalid.')
    }
    if (!Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0) {
      return fail('ARCHIVE_ENTRY_INVALID', 'Archive compressed size is invalid.')
    }
    if (entry.type === 'directory') {
      if (entry.size !== 0) return fail('ARCHIVE_ENTRY_INVALID', 'Directory entries must be empty.')
      await stage.createDirectory(path)
      extracted.push({ path, type: 'directory', size: 0, sha256: null })
      continue
    }
    if (entry.size > limits.maximumFileBytes) {
      return fail('ARCHIVE_LIMIT_EXCEEDED', 'Archive file exceeds its size limit.')
    }
    expandedBytes += entry.size
    if (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maximumExpandedBytes) {
      return fail('ARCHIVE_LIMIT_EXCEEDED', 'Archive exceeds its expanded size limit.')
    }
    if (
      (entry.compressedSize === 0 && entry.size > 0) ||
      entry.size / Math.max(1, entry.compressedSize) > limits.maximumCompressionRatio
    ) {
      return fail('ARCHIVE_LIMIT_EXCEEDED', 'Archive entry exceeds its compression ratio limit.')
    }
    if (path.toLowerCase().endsWith('.node')) {
      return fail('ARCHIVE_CONTENT_FORBIDDEN', 'Native Node addons are forbidden.')
    }
    const result = await streamFile(
      entry,
      stage,
      path === 'manifest.json',
      limits.maximumManifestBytes
    )
    extracted.push(result.extracted)
    if (result.captured !== null) manifestBytes = result.captured
  }
  if (manifestBytes === null) return fail('MANIFEST_INVALID', 'Archive is missing manifest.json.')
  const manifestEntry = extracted.find((entry) => entry.path === 'manifest.json')
  if (manifestEntry?.sha256 === null || manifestEntry?.sha256 === undefined) {
    return fail('MANIFEST_INVALID', 'Archive is missing a regular manifest.json file.')
  }
  return {
    entries: extracted,
    manifest: parseAndValidateManifest(manifestBytes),
    manifestSha256: manifestEntry.sha256,
  }
}
