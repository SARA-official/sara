import type { PluginRuntimeVersionSetV1 } from '@sara/plugin-contracts'

import type { AttestedPluginBundle } from '../ports'

export type ArchiveEntryType =
  | 'file'
  | 'directory'
  | 'symbolic_link'
  | 'hard_link'
  | 'character_device'
  | 'block_device'
  | 'fifo'
  | 'unsupported'

export interface BundleImportLimits {
  readonly maximumArchiveBytes: number
  readonly maximumEntries: number
  readonly maximumPathBytes: number
  readonly maximumFileBytes: number
  readonly maximumExpandedBytes: number
  readonly maximumCompressionRatio: number
  readonly maximumManifestBytes: number
}

export interface ArchiveSourcePort {
  open(): AsyncIterable<Uint8Array>
}

export interface StagedArchivePort {
  readonly archiveSha256: string
  readonly archiveBytes: number
  open(): AsyncIterable<Uint8Array>
}

export interface ArchiveEntry {
  readonly path: string
  readonly type: ArchiveEntryType
  readonly size: number
  readonly compressedSize: number
  open(): AsyncIterable<Uint8Array>
}

/**
 * Dependency-free boundary for the reviewed tar implementation. Implementations must parse only
 * the exact bytes exposed by StagedArchivePort and must not discover host files.
 */
export interface ArchiveReaderPort {
  entries(archive: StagedArchivePort): AsyncIterable<ArchiveEntry>
}

export interface ExtractedBundleEntry {
  readonly path: string
  readonly type: 'file' | 'directory'
  readonly size: number
  readonly sha256: string | null
}

export interface BundleStageSnapshot {
  /** Runtime-nominal identity owned by this exact readback instance. */
  readonly identity: object
  readonly entries: readonly ExtractedBundleEntry[]
}

export interface BundleReadbackPort {
  readBackSnapshot(): Promise<BundleStageSnapshot>
  readFile(path: string, maximumBytes: number): Promise<Uint8Array>
}

export interface BundleStagePort extends BundleReadbackPort {
  readonly archive: StagedArchivePort
  createDirectory(path: string): Promise<void>
  writeFile(input: {
    readonly path: string
    readonly expectedBytes: number
    readonly content: AsyncIterable<Uint8Array>
  }): Promise<{ readonly bytes: number; readonly sha256: string }>
  discard(): Promise<void>
}

/**
 * Untrusted publication metadata used by the content-addressed filesystem mechanism. It contains
 * no Core eligibility, key authority, review, integrity, or immutability assertion.
 */
export interface BundlePublishMetadata {
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly bundleSha256: string
  readonly contentTreeSha256: string
  readonly manifestSha256: string
}

/**
 * A mechanically published, unsealed release. This record is deliberately not assignable to
 * AttestedPluginBundle and MUST NOT be used for execution.
 */
export interface UnsealedPublishedBundle {
  readonly storeIdentity: object
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly rootPath: string
  readonly bundleSha256: string
  readonly contentTreeSha256: string
  readonly manifestSha256: string
}

export type StageArchiveResult =
  | { readonly status: 'staged'; readonly stage: BundleStagePort }
  | {
      readonly status: 'existing_unsealed'
      readonly bundle: UnsealedPublishedBundle
      readonly readback: BundleReadbackPort
    }
  | { readonly status: 'content_address_conflict' }

/**
 * Structural by design because this is only a byte-storage mechanism. It cannot mint executable
 * trust. A future production composition must wrap it in a module-private, runtime-nominal store
 * authority and sealed read-only root attestation.
 */
export interface ContentAddressedBundleStorePort {
  stageArchive(input: {
    readonly source: ArchiveSourcePort
    readonly maximumArchiveBytes: number
  }): Promise<StageArchiveResult>
  commit(input: {
    readonly stage: BundleStagePort
    readonly validatedSnapshot: BundleStageSnapshot
    readonly metadata: BundlePublishMetadata
  }): Promise<
    | {
        readonly status: 'published_unsealed' | 'existing_unsealed'
        readonly bundle: UnsealedPublishedBundle
        readonly readback: BundleReadbackPort
      }
    | { readonly status: 'content_address_conflict' | 'stage_changed' }
  >
}

export interface BundleImportRequest {
  readonly contentTree: unknown
  readonly detachedSignature: unknown
  readonly releaseId: string
  readonly pluginVersionId: string
  readonly pluginSlug: string
  readonly pluginVersion: string
  readonly expectedRuntimeVersions: PluginRuntimeVersionSetV1
  readonly sbom: { readonly path: string; readonly sha256: string }
  readonly buildReport: { readonly path: string; readonly sha256: string }
  readonly trustStore: {
    readonly storeId: string
    readonly revision: string
    readonly rootSha256: string
    readonly keyRecordSha256: string
  }
  readonly publication: {
    readonly publicationId: string
    readonly publisherInstanceId: string
    readonly atomicSwitchSha256: string
  }
}

export type BundleImportResult =
  | { readonly status: 'installed' | 'existing_identical'; readonly bundle: AttestedPluginBundle }
  | { readonly status: 'rejected'; readonly code: BundleRejectionCode }

export type BundleRejectionCode =
  | 'PRODUCTION_AUTHORITY_UNAVAILABLE'
  | 'ARCHIVE_LIMIT_EXCEEDED'
  | 'ARCHIVE_ENTRY_INVALID'
  | 'ARCHIVE_PATH_INVALID'
  | 'ARCHIVE_PATH_DUPLICATE'
  | 'ARCHIVE_CONTENT_FORBIDDEN'
  | 'MANIFEST_INVALID'
  | 'MANIFEST_INSTALL_SCRIPT_FORBIDDEN'
  | 'DECLARED_FILE_MISSING'
  | 'INTEGRITY_ATTESTATION_INVALID'
  | 'CONTENT_ADDRESS_CONFLICT'
  | 'STAGE_CHANGED'
