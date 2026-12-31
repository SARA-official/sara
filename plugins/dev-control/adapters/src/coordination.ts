/**
 * DEV-506 `.coordination` source adapter.
 *
 * A pure, offline, read-only reader of the SARA host coordination mailbox. The returned state is
 * the only persistence artifact: the adapter performs no database, schema, migration, outbox,
 * network, or host-process operation. Files are opened `O_RDONLY | O_NOFOLLOW` only, and the
 * adapter never writes, renames, unlinks, or touches file times in the source tree.
 *
 * The mailbox root accepted by `readCoordinationMailbox` must equal the package-owned constant
 * `COORDINATION_MAILBOX_ROOT`; every other root receives the typed `PROJECT_NOT_SARA` denial and
 * never a silent empty result. The relative allowlist below that root is a fixed constant, not
 * configuration: `inbox/*.md`, `outbox/*.md`, `outbox/*.json`, `sessions/*.md`, `README.md`, and
 * root `BROADCAST-*.md`. Everything else is denied, and every symlink is rejected.
 *
 * Source hashes are sha256 over raw file bytes without normalization: the file is the source of
 * truth. Records structure (headers, ack lines, card fields) and surfaces contradictions as data;
 * it never arbitrates semantics and never treats terminal prose as canonical truth.
 *
 * This module is internal to the plugin package. The public package exports are unchanged and a
 * later integration defines the public seam.
 */

import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, open, readdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

/** Package-owned anchor fixed for this host; the SARA-specific root allowlist is this constant. */
export const COORDINATION_MAILBOX_ROOT = '/srv/sara/.coordination'

const MAX_MAILBOX_FILE_BYTES = 256 * 1024
const MAX_MAILBOX_FILES = 4096
const MAX_DENIED_ENTRIES = 1024
const MAX_LINE_COUNT = 32_768
const MAX_STRUCTURED_ENTRIES = 4096
const MAX_HEADER_ENTRIES = 128
const MAX_HEADER_VALUE_CHARS = 8192
const MAX_TEXT_CHARS = 8192
const MAX_NAME_CHARS = 1024
const MAX_NAME_BYTES = 1024
const MAX_ROOT_CHARS = 4096
const MAX_PRIOR_CONFLICTS = 65_536
const HEX_64 = /^[0-9a-f]{64}$/u
const ACK_LINE = /^(ACK|UPDATE|REPORT)[ \t]+([^ \t]+)[ \t]*(.*)$/u
const TIMESTAMP_SHAPE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/u
const HEADING_LINE = /^(#{1,6})[ \t]+(.*)$/u
const HEADER_LINE = /^([A-Za-z][A-Za-z0-9_-]{0,63}):(?:[ \t]+(.*))?$/u
const SESSION_TITLE = /^# session:[ \t]*(.*)$/u

export type CoordinationFileKind = 'inbox' | 'outbox' | 'session_card' | 'protocol'

export type CoordinationReadDeniedReason =
  | 'PROJECT_NOT_SARA'
  | 'ROOT_UNAVAILABLE'
  | 'SNAPSHOT_UNSTABLE'
  | 'FILESET_TOO_LARGE'
  | 'FILESYSTEM_ERROR'

export type CoordinationDeniedReason =
  | 'NOT_ALLOWLISTED'
  | 'SYMLINK'
  | 'NOT_A_FILE'
  | 'DIRECTORY_REJECTED'

export type CoordinationRejectedReason = 'FILE_TOO_LARGE' | 'NOT_UTF8'

export type CoordinationConflictReason = 'CONTENT_CHANGED' | 'APPEND_FRONTIER_VIOLATION'

export interface CoordinationDeniedEntry {
  readonly path: string
  readonly reason: CoordinationDeniedReason
}

export interface CoordinationAckLine {
  readonly line: number
  readonly kind: 'ACK' | 'UPDATE' | 'REPORT'
  /** Raw timestamp token when it is shaped like ISO-8601; never semantically interpreted. */
  readonly timestamp: string | null
  readonly rest: string
}

export interface CoordinationHeadingLine {
  readonly line: number
  readonly level: number
  readonly text: string
}

export interface CoordinationInboxContent {
  readonly type: 'inbox'
  readonly line_count: number
  readonly ack_lines: readonly CoordinationAckLine[]
  readonly headings: readonly CoordinationHeadingLine[]
  readonly truncated: boolean
}

export interface CoordinationOutboxContent {
  readonly type: 'outbox_message'
  readonly format: 'markdown' | 'json'
  readonly headers: Readonly<Record<string, string>>
  readonly duplicate_header_keys: readonly string[]
  readonly body_line_count: number
  readonly json_valid: boolean | null
  readonly truncated: boolean
}

export interface CoordinationSessionCardContent {
  readonly type: 'session_card'
  readonly name: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly duplicate_header_keys: readonly string[]
  readonly body_line_count: number
  readonly truncated: boolean
}

export interface CoordinationProtocolContent {
  readonly type: 'protocol_document'
  readonly line_count: number
  readonly truncated: boolean
}

export type CoordinationParsedContent =
  | CoordinationInboxContent
  | CoordinationOutboxContent
  | CoordinationSessionCardContent
  | CoordinationProtocolContent

export interface CoordinationPresentRecord {
  readonly status: 'present'
  /** Allowlisted relative path; the stable external identifier for DEV-402 columns. */
  readonly external_id: string
  readonly path: string
  readonly kind: CoordinationFileKind
  /** sha256 over the raw file bytes; no normalization is applied. */
  readonly sha256: string
  readonly size: number
  readonly mtime_ms: number
  readonly observed_at: string
  readonly parsed: CoordinationParsedContent
}

export interface CoordinationRejectedRecord {
  readonly status: 'rejected'
  readonly external_id: string
  readonly path: string
  readonly kind: CoordinationFileKind
  /** Null when the file exceeded the byte cap and was never read or hashed. */
  readonly sha256: string | null
  readonly size: number
  readonly reason: CoordinationRejectedReason
  readonly observed_at: string
}

export interface CoordinationAbsentRecord {
  readonly status: 'absent'
  readonly external_id: string
  readonly path: string
  readonly kind: CoordinationFileKind
  readonly last_sha256: string
  readonly last_size: number
  readonly last_observed_at: string
}

export type CoordinationFileRecord =
  | CoordinationPresentRecord
  | CoordinationRejectedRecord
  | CoordinationAbsentRecord

export interface CoordinationConflictSide {
  readonly sha256: string
  readonly size: number
  readonly observed_at: string
}

/** Durable evidence that one external id carried different content across runs. Never arbitrated. */
export interface CoordinationConflictRecord {
  readonly conflict_id: string
  readonly external_id: string
  readonly kind: CoordinationFileKind
  readonly reason: CoordinationConflictReason
  readonly prior: CoordinationConflictSide
  readonly current: CoordinationConflictSide
  readonly detected_at: string
}

export interface CoordinationCursorFileEntry {
  readonly status: 'present' | 'absent'
  readonly kind: CoordinationFileKind
  readonly sha256: string
  readonly size: number
  readonly mtime_ms: number
  readonly observed_at: string
  /** Inbox files keep an append frontier: the prior bytes must prefix the current bytes. */
  readonly append_only: boolean
}

/** JSON-safe typed seam for a later DEV-402 `source_adapter.cursor_json` column. */
export interface CoordinationSourceCursor {
  readonly schema_version: 1
  readonly root: string
  readonly observed_at: string
  readonly files: Readonly<Record<string, CoordinationCursorFileEntry>>
}

export interface CoordinationSourceState {
  readonly schema_version: 1
  readonly cursor: CoordinationSourceCursor
  readonly conflicts: readonly CoordinationConflictRecord[]
}

export interface CoordinationMailboxReadSuccess {
  readonly ok: true
  readonly root: string
  readonly observed_at: string
  readonly records: readonly CoordinationFileRecord[]
  readonly denied: readonly CoordinationDeniedEntry[]
  readonly state: CoordinationSourceState
}

export interface CoordinationMailboxReadDenied {
  readonly ok: false
  readonly reason: CoordinationReadDeniedReason
  readonly detail: string
}

export type CoordinationMailboxReadResult =
  | CoordinationMailboxReadSuccess
  | CoordinationMailboxReadDenied

export interface CoordinationReadOptions {
  readonly priorState?: CoordinationSourceState | null
  readonly now?: () => Date
}

export interface CoordinationObservedFile {
  readonly external_id: string
  readonly kind: CoordinationFileKind
  readonly sha256: string
  readonly size: number
  readonly mtime_ms: number
  readonly bytes: Uint8Array
}

export interface CoordinationObservation {
  readonly root: string
  readonly observed_at: string
  readonly files: readonly CoordinationObservedFile[]
}

export interface CoordinationAbsentEntry {
  readonly external_id: string
  readonly kind: CoordinationFileKind
  readonly last_sha256: string
  readonly last_size: number
  readonly last_observed_at: string
}

export interface CoordinationReconciliation {
  readonly state: CoordinationSourceState
  readonly absent: readonly CoordinationAbsentEntry[]
}

interface StableFileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly uid: bigint
  readonly nlink: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

export interface MailboxFileSnapshot extends StableFileIdentity {
  readonly external_id: string
  readonly kind: CoordinationFileKind
}

export interface MailboxDirectorySnapshot {
  readonly segment: string
  readonly dev: bigint
  readonly ino: bigint
}

export interface MailboxEnumeration {
  readonly rootDev: bigint
  readonly rootIno: bigint
  readonly directories: readonly MailboxDirectorySnapshot[]
  readonly files: readonly MailboxFileSnapshot[]
  readonly denied: readonly CoordinationDeniedEntry[]
}

class CoordinationReadFailure extends Error {
  constructor(
    readonly code: Exclude<CoordinationReadDeniedReason, 'PROJECT_NOT_SARA' | 'ROOT_UNAVAILABLE'>,
    message: string
  ) {
    super(message)
    this.name = 'CoordinationReadFailure'
  }
}

const compareUtf8 = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))

const filesystemErrorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined

const deny = (
  reason: CoordinationReadDeniedReason,
  detail: string
): CoordinationMailboxReadDenied => Object.freeze({ ok: false as const, reason, detail })

const stableFileIdentity = (details: BigIntStats): StableFileIdentity =>
  Object.freeze({
    dev: details.dev,
    ino: details.ino,
    mode: details.mode,
    uid: details.uid,
    nlink: details.nlink,
    size: details.size,
    mtimeNs: details.mtimeNs,
    ctimeNs: details.ctimeNs,
  })

const sameStableFileIdentity = (left: StableFileIdentity, right: StableFileIdentity): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.uid === right.uid &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs

const mtimeMilliseconds = (mtimeNs: bigint): number => {
  const value = Number(mtimeNs / 1_000_000n)
  if (!Number.isSafeInteger(value)) {
    throw new CoordinationReadFailure('FILESYSTEM_ERROR', 'Mailbox file mtime is out of range')
  }
  return value
}

interface AllowlistedDirectory {
  readonly segment: string
  readonly kind: CoordinationFileKind
  readonly extensions: readonly string[]
}

const ALLOWED_DIRECTORIES: readonly AllowlistedDirectory[] = Object.freeze([
  Object.freeze({ segment: 'inbox', kind: 'inbox', extensions: Object.freeze(['.md']) }),
  Object.freeze({
    segment: 'outbox',
    kind: 'outbox',
    extensions: Object.freeze(['.md', '.json']),
  }),
  Object.freeze({ segment: 'sessions', kind: 'session_card', extensions: Object.freeze(['.md']) }),
])

const containsControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0)!
    return code <= 0x1f || code === 0x7f
  })

const validMailboxName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= MAX_NAME_BYTES &&
  Buffer.byteLength(name, 'utf8') <= MAX_NAME_BYTES &&
  !name.startsWith('.') &&
  !name.includes('..') &&
  !containsControlCharacter(name)

const hasListedExtension = (name: string, extensions: readonly string[]): boolean =>
  extensions.some((extension) => name.length > extension.length && name.endsWith(extension))

const classifyRootName = (name: string): CoordinationFileKind | null => {
  if (name === 'README.md') return 'protocol'
  if (
    name.startsWith('BROADCAST-') &&
    name.length > 'BROADCAST-'.length + '.md'.length &&
    name.endsWith('.md')
  ) {
    return 'protocol'
  }
  return null
}

/** Classifies a stored external id back into its allowlisted kind; null when it is not one. */
export const classifyCoordinationExternalId = (externalId: string): CoordinationFileKind | null => {
  if (
    externalId.length === 0 ||
    externalId.length > MAX_NAME_BYTES * 2 ||
    externalId.includes('\0')
  ) {
    return null
  }
  const separator = externalId.indexOf('/')
  if (separator === -1) {
    return validMailboxName(externalId) ? classifyRootName(externalId) : null
  }
  if (externalId.lastIndexOf('/') !== separator) return null
  const segment = externalId.slice(0, separator)
  const name = externalId.slice(separator + 1)
  const directory = ALLOWED_DIRECTORIES.find((candidate) => candidate.segment === segment)
  if (directory === undefined || !validMailboxName(name)) return null
  return hasListedExtension(name, directory.extensions) ? directory.kind : null
}

const walkFailure = (error: unknown): CoordinationReadFailure => {
  const code = filesystemErrorCode(error)
  return new CoordinationReadFailure(
    code === 'ENOENT' || code === 'ENOTDIR' ? 'SNAPSHOT_UNSTABLE' : 'FILESYSTEM_ERROR',
    'Coordination mailbox enumeration failed'
  )
}

/**
 * Enumerates the allowlisted mailbox tree without following any symlink. Runs before and after the
 * read phase; the two enumerations must be identical or the run fails.
 */
const walkMailbox = async (root: string): Promise<MailboxEnumeration> => {
  let rootDetails: BigIntStats
  try {
    rootDetails = await lstat(root, { bigint: true })
  } catch (error) {
    throw walkFailure(error)
  }
  const directories: MailboxDirectorySnapshot[] = []
  const files: MailboxFileSnapshot[] = []
  const denied: CoordinationDeniedEntry[] = []
  const pushDenied = (path: string, reason: CoordinationDeniedReason): void => {
    if (denied.length >= MAX_DENIED_ENTRIES) {
      throw new CoordinationReadFailure('FILESET_TOO_LARGE', 'Mailbox denial list exceeded')
    }
    denied.push(Object.freeze({ path, reason }))
  }
  const pushFile = (snapshot: MailboxFileSnapshot): void => {
    if (files.length >= MAX_MAILBOX_FILES) {
      throw new CoordinationReadFailure('FILESET_TOO_LARGE', 'Mailbox file count exceeded')
    }
    files.push(Object.freeze(snapshot))
  }

  let rootNames: string[]
  try {
    rootNames = (await readdir(root)).sort(compareUtf8)
  } catch (error) {
    throw walkFailure(error)
  }

  for (const name of rootNames) {
    const directory = ALLOWED_DIRECTORIES.find((candidate) => candidate.segment === name)
    if (directory !== undefined) {
      const segmentPath = `${root}/${name}`
      let segmentDetails: BigIntStats
      try {
        segmentDetails = await lstat(segmentPath, { bigint: true })
      } catch (error) {
        throw walkFailure(error)
      }
      if (segmentDetails.isSymbolicLink() || !segmentDetails.isDirectory()) {
        pushDenied(name, segmentDetails.isSymbolicLink() ? 'SYMLINK' : 'DIRECTORY_REJECTED')
        continue
      }
      directories.push(
        Object.freeze({ segment: name, dev: segmentDetails.dev, ino: segmentDetails.ino })
      )
      let memberNames: string[]
      try {
        memberNames = (await readdir(segmentPath)).sort(compareUtf8)
      } catch (error) {
        throw walkFailure(error)
      }
      for (const member of memberNames) {
        const externalId = `${name}/${member}`
        if (!validMailboxName(member) || !hasListedExtension(member, directory.extensions)) {
          pushDenied(externalId, 'NOT_ALLOWLISTED')
          continue
        }
        let memberDetails: BigIntStats
        try {
          memberDetails = await lstat(`${segmentPath}/${member}`, { bigint: true })
        } catch (error) {
          throw walkFailure(error)
        }
        if (memberDetails.isSymbolicLink()) {
          pushDenied(externalId, 'SYMLINK')
          continue
        }
        if (!memberDetails.isFile()) {
          pushDenied(externalId, 'NOT_A_FILE')
          continue
        }
        pushFile(
          Object.freeze({
            external_id: externalId,
            kind: directory.kind,
            ...stableFileIdentity(memberDetails),
          })
        )
      }
      continue
    }

    const rootKind = classifyRootName(name)
    if (rootKind === null) {
      pushDenied(name, 'NOT_ALLOWLISTED')
      continue
    }
    let entryDetails: BigIntStats
    try {
      entryDetails = await lstat(`${root}/${name}`, { bigint: true })
    } catch (error) {
      throw walkFailure(error)
    }
    if (entryDetails.isSymbolicLink()) {
      pushDenied(name, 'SYMLINK')
      continue
    }
    if (!entryDetails.isFile()) {
      pushDenied(name, 'NOT_A_FILE')
      continue
    }
    pushFile(
      Object.freeze({ external_id: name, kind: rootKind, ...stableFileIdentity(entryDetails) })
    )
  }

  files.sort((left, right) => compareUtf8(left.external_id, right.external_id))
  denied.sort(
    (left, right) => compareUtf8(left.path, right.path) || compareUtf8(left.reason, right.reason)
  )
  return Object.freeze({
    rootDev: rootDetails.dev,
    rootIno: rootDetails.ino,
    directories: Object.freeze(directories),
    files: Object.freeze(files),
    denied: Object.freeze(denied),
  })
}

/** Compares two mailbox enumerations field by field; any difference fails the run. */
export const sameMailboxEnumeration = (
  left: MailboxEnumeration,
  right: MailboxEnumeration
): boolean => {
  if (left.rootDev !== right.rootDev || left.rootIno !== right.rootIno) return false
  if (left.directories.length !== right.directories.length) return false
  for (let index = 0; index < left.directories.length; index += 1) {
    const before = left.directories[index]!
    const after = right.directories[index]!
    if (before.segment !== after.segment || before.dev !== after.dev || before.ino !== after.ino) {
      return false
    }
  }
  if (left.files.length !== right.files.length) return false
  for (let index = 0; index < left.files.length; index += 1) {
    const before = left.files[index]!
    const after = right.files[index]!
    if (
      before.external_id !== after.external_id ||
      before.kind !== after.kind ||
      !sameStableFileIdentity(before, after)
    ) {
      return false
    }
  }
  if (left.denied.length !== right.denied.length) return false
  for (let index = 0; index < left.denied.length; index += 1) {
    const before = left.denied[index]!
    const after = right.denied[index]!
    if (before.path !== after.path || before.reason !== after.reason) return false
  }
  return true
}

interface MailboxFileRead {
  readonly snapshot: MailboxFileSnapshot
  readonly outcome:
    | { readonly status: 'read'; readonly sha256: string; readonly bytes: Uint8Array }
    | { readonly status: 'oversize' }
}

/**
 * Reads one snapshotted file `O_RDONLY | O_NOFOLLOW`, bounded by the byte cap, and verifies the
 * file's stable identity before, during, and after the read. Never writes anything.
 */
const readMailboxFile = async (
  root: string,
  snapshot: MailboxFileSnapshot
): Promise<MailboxFileRead> => {
  if (snapshot.size > BigInt(MAX_MAILBOX_FILE_BYTES)) {
    return Object.freeze({ snapshot, outcome: Object.freeze({ status: 'oversize' as const }) })
  }
  const absolute = `${root}/${snapshot.external_id}`
  let handle: FileHandle
  try {
    handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    const code = filesystemErrorCode(error)
    throw new CoordinationReadFailure(
      code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR'
        ? 'SNAPSHOT_UNSTABLE'
        : 'FILESYSTEM_ERROR',
      `Coordination mailbox file cannot be opened securely: ${snapshot.external_id}`
    )
  }
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || !sameStableFileIdentity(stableFileIdentity(before), snapshot)) {
      throw new CoordinationReadFailure(
        'SNAPSHOT_UNSTABLE',
        `Coordination mailbox file changed before it was read: ${snapshot.external_id}`
      )
    }
    const buffer = Buffer.alloc(Number(before.size))
    let position = 0
    while (position < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        position,
        buffer.byteLength - position,
        position
      )
      if (bytesRead === 0) {
        throw new CoordinationReadFailure(
          'SNAPSHOT_UNSTABLE',
          `Coordination mailbox file changed while it was read: ${snapshot.external_id}`
        )
      }
      position += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    const pathDetails = await lstat(absolute, { bigint: true })
    if (
      !sameStableFileIdentity(stableFileIdentity(before), stableFileIdentity(after)) ||
      !sameStableFileIdentity(stableFileIdentity(after), stableFileIdentity(pathDetails))
    ) {
      throw new CoordinationReadFailure(
        'SNAPSHOT_UNSTABLE',
        `Coordination mailbox file changed while it was read: ${snapshot.external_id}`
      )
    }
    return Object.freeze({
      snapshot,
      outcome: Object.freeze({
        status: 'read' as const,
        sha256: createHash('sha256').update(buffer).digest('hex'),
        bytes: buffer,
      }),
    })
  } finally {
    await handle.close()
  }
}

const capChars = (value: string, maximum: number): string =>
  value.length > maximum ? value.slice(0, maximum) : value

const sanitized = (value: string): string => value.replace(/\0/g, '\uFFFD')

const splitMailboxLines = (
  text: string
): { readonly lines: readonly string[]; readonly count: number; readonly truncated: boolean } => {
  if (text === '') return Object.freeze({ lines: Object.freeze([]), count: 0, truncated: false })
  const parts = text.split('\n')
  if (parts[parts.length - 1] === '') parts.pop()
  const truncated = parts.length > MAX_LINE_COUNT
  const selected = truncated ? parts.slice(0, MAX_LINE_COUNT) : parts
  return Object.freeze({
    lines: Object.freeze(
      selected.map((line) => sanitized(line.endsWith('\r') ? line.slice(0, -1) : line))
    ),
    count: parts.length,
    truncated,
  })
}

const parseInboxContent = (text: string): CoordinationInboxContent => {
  const { lines, count, truncated } = splitMailboxLines(text)
  const ackLines: CoordinationAckLine[] = []
  const headings: CoordinationHeadingLine[] = []
  let capped = truncated
  lines.forEach((line, index) => {
    const ack = ACK_LINE.exec(line)
    if (ack !== null) {
      if (ackLines.length >= MAX_STRUCTURED_ENTRIES) {
        capped = true
        return
      }
      const timestamp = ack[2]!
      ackLines.push(
        Object.freeze({
          line: index + 1,
          kind: ack[1] as CoordinationAckLine['kind'],
          timestamp: TIMESTAMP_SHAPE.test(timestamp) ? timestamp : null,
          rest: capChars(ack[3] ?? '', MAX_TEXT_CHARS),
        })
      )
      return
    }
    const heading = HEADING_LINE.exec(line)
    if (heading !== null) {
      if (headings.length >= MAX_STRUCTURED_ENTRIES) {
        capped = true
        return
      }
      headings.push(
        Object.freeze({
          line: index + 1,
          level: heading[1]!.length,
          text: capChars(heading[2]!, MAX_TEXT_CHARS),
        })
      )
    }
  })
  return Object.freeze({
    type: 'inbox',
    line_count: count,
    ack_lines: Object.freeze(ackLines),
    headings: Object.freeze(headings),
    truncated: capped,
  })
}

const parseHeaderBlock = (
  lines: readonly string[],
  start: number
): {
  readonly headers: Record<string, string>
  readonly duplicates: string[]
  readonly consumed: number
  readonly capped: boolean
} => {
  const headers: Record<string, string> = {}
  const duplicates: string[] = []
  let consumed = 0
  let capped = false
  for (let index = start; index < lines.length; index += 1) {
    const match = HEADER_LINE.exec(lines[index]!)
    if (match === null) break
    const value = match[2] ?? ''
    if (value.length > MAX_HEADER_VALUE_CHARS) break
    if (consumed >= MAX_HEADER_ENTRIES) {
      capped = true
      break
    }
    const key = match[1]!
    if (Object.prototype.hasOwnProperty.call(headers, key)) {
      if (!duplicates.includes(key)) duplicates.push(key)
    } else {
      headers[key] = value
    }
    consumed += 1
  }
  return Object.freeze({ headers, duplicates, consumed, capped })
}

const parseOutboxContent = (
  text: string,
  format: 'markdown' | 'json'
): CoordinationOutboxContent => {
  const { lines, count, truncated } = splitMailboxLines(text)
  const block = parseHeaderBlock(lines, 0)
  let jsonValid: boolean | null = null
  if (format === 'json') {
    try {
      JSON.parse(text)
      jsonValid = true
    } catch {
      jsonValid = false
    }
  }
  return Object.freeze({
    type: 'outbox_message',
    format,
    headers: Object.freeze(block.headers),
    duplicate_header_keys: Object.freeze(block.duplicates),
    body_line_count: count - block.consumed,
    json_valid: jsonValid,
    truncated: truncated || block.capped,
  })
}

const parseSessionCardContent = (text: string): CoordinationSessionCardContent => {
  const { lines, count, truncated } = splitMailboxLines(text)
  let name: string | null = null
  let titleConsumed = 0
  const first = lines[0]
  if (first !== undefined) {
    const title = SESSION_TITLE.exec(first)
    if (title !== null) {
      const candidate = capChars(title[1]!.trim(), MAX_NAME_CHARS)
      name = candidate.length === 0 ? null : candidate
      titleConsumed = 1
    }
  }
  const block = parseHeaderBlock(lines, titleConsumed)
  return Object.freeze({
    type: 'session_card',
    name,
    headers: Object.freeze(block.headers),
    duplicate_header_keys: Object.freeze(block.duplicates),
    body_line_count: count - titleConsumed - block.consumed,
    truncated: truncated || block.capped,
  })
}

const parseProtocolContent = (text: string): CoordinationProtocolContent => {
  const { count, truncated } = splitMailboxLines(text)
  return Object.freeze({ type: 'protocol_document', line_count: count, truncated })
}

const parseMailboxFileContent = (
  kind: CoordinationFileKind,
  externalId: string,
  text: string
): CoordinationParsedContent => {
  if (kind === 'inbox') return parseInboxContent(text)
  if (kind === 'outbox') {
    return parseOutboxContent(text, externalId.endsWith('.json') ? 'json' : 'markdown')
  }
  if (kind === 'session_card') return parseSessionCardContent(text)
  return parseProtocolContent(text)
}

const isSafeNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isBoundedString = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum && !value.includes('\0')

const COORDINATION_KINDS: readonly string[] = Object.freeze([
  'inbox',
  'outbox',
  'session_card',
  'protocol',
])

const invalidPriorState = (): never => {
  throw new Error('Coordination prior state is invalid')
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const validatedCursorEntry = (
  externalId: string,
  entry: unknown
): { readonly externalId: string; readonly entry: CoordinationCursorFileEntry } => {
  const kind = classifyCoordinationExternalId(externalId)
  if (kind === null || !isPlainRecord(entry)) return invalidPriorState()
  const status = entry.status
  const entryKind = entry.kind
  const sha256 = entry.sha256
  const observedAt = entry.observed_at
  const appendOnly = entry.append_only
  const mtimeMs = entry.mtime_ms
  const size = entry.size
  if (
    (status !== 'present' && status !== 'absent') ||
    typeof entryKind !== 'string' ||
    !COORDINATION_KINDS.includes(entryKind) ||
    entryKind !== kind ||
    typeof sha256 !== 'string' ||
    !HEX_64.test(sha256) ||
    !isSafeNonNegativeInteger(size) ||
    size > MAX_MAILBOX_FILE_BYTES ||
    typeof mtimeMs !== 'number' ||
    !Number.isSafeInteger(mtimeMs) ||
    !isBoundedString(observedAt, 64) ||
    typeof appendOnly !== 'boolean' ||
    appendOnly !== (kind === 'inbox')
  ) {
    return invalidPriorState()
  }
  return Object.freeze({
    externalId,
    entry: Object.freeze({
      status,
      kind: entryKind,
      sha256,
      size,
      mtime_ms: mtimeMs,
      observed_at: observedAt,
      append_only: appendOnly,
    }),
  })
}

const validatedConflictSide = (side: unknown): CoordinationConflictSide => {
  if (!isPlainRecord(side)) return invalidPriorState()
  const sha256 = side.sha256
  const size = side.size
  const observedAt = side.observed_at
  if (
    typeof sha256 !== 'string' ||
    !HEX_64.test(sha256) ||
    !isSafeNonNegativeInteger(size) ||
    size > MAX_MAILBOX_FILE_BYTES ||
    !isBoundedString(observedAt, 64)
  ) {
    return invalidPriorState()
  }
  return Object.freeze({ sha256, size, observed_at: observedAt })
}

const validatedConflict = (conflict: unknown): CoordinationConflictRecord => {
  if (!isPlainRecord(conflict)) return invalidPriorState()
  const conflictId = conflict.conflict_id
  const externalId = conflict.external_id
  const reason = conflict.reason
  const detectedAt = conflict.detected_at
  const conflictKind = conflict.kind
  if (
    typeof conflictId !== 'string' ||
    !HEX_64.test(conflictId) ||
    typeof externalId !== 'string' ||
    (reason !== 'CONTENT_CHANGED' && reason !== 'APPEND_FRONTIER_VIOLATION') ||
    !isBoundedString(detectedAt, 64)
  ) {
    return invalidPriorState()
  }
  const kind = classifyCoordinationExternalId(externalId)
  if (
    kind === null ||
    typeof conflictKind !== 'string' ||
    !COORDINATION_KINDS.includes(conflictKind) ||
    conflictKind !== kind
  ) {
    return invalidPriorState()
  }
  return Object.freeze({
    conflict_id: conflictId,
    external_id: externalId,
    kind: conflictKind,
    reason,
    prior: validatedConflictSide(conflict.prior),
    current: validatedConflictSide(conflict.current),
    detected_at: detectedAt,
  })
}

const validatedPriorState = (
  prior: CoordinationSourceState | null | undefined
): CoordinationSourceState | null => {
  if (prior === null || prior === undefined) return null
  if (
    typeof prior !== 'object' ||
    prior === null ||
    Array.isArray(prior) ||
    prior.schema_version !== 1 ||
    typeof prior.cursor !== 'object' ||
    prior.cursor === null ||
    Array.isArray(prior.cursor) ||
    prior.cursor.schema_version !== 1 ||
    !isBoundedString(prior.cursor.root, MAX_ROOT_CHARS) ||
    !isBoundedString(prior.cursor.observed_at, 64) ||
    typeof prior.cursor.files !== 'object' ||
    prior.cursor.files === null ||
    Array.isArray(prior.cursor.files) ||
    !Array.isArray(prior.conflicts) ||
    prior.conflicts.length > MAX_PRIOR_CONFLICTS
  ) {
    return invalidPriorState()
  }
  const files: Record<string, CoordinationCursorFileEntry> = {}
  for (const [externalId, entry] of Object.entries(prior.cursor.files)) {
    const validated = validatedCursorEntry(externalId, entry)
    if (Object.prototype.hasOwnProperty.call(files, validated.externalId)) {
      return invalidPriorState()
    }
    files[validated.externalId] = validated.entry
  }
  const seen = new Set<string>()
  const conflicts = prior.conflicts.map((conflict) => {
    const validated = validatedConflict(conflict)
    if (seen.has(validated.conflict_id)) return invalidPriorState()
    seen.add(validated.conflict_id)
    return validated
  })
  conflicts.sort((left, right) => compareUtf8(left.conflict_id, right.conflict_id))
  return Object.freeze({
    schema_version: 1,
    cursor: Object.freeze({
      schema_version: 1,
      root: prior.cursor.root,
      observed_at: prior.cursor.observed_at,
      files: Object.freeze(files),
    }),
    conflicts: Object.freeze(conflicts),
  })
}

const conflictIdentifier = (input: {
  readonly externalId: string
  readonly reason: CoordinationConflictReason
  readonly priorSha256: string
  readonly currentSha256: string
}): string =>
  createHash('sha256')
    .update(`${input.reason}\n${input.externalId}\n${input.priorSha256}\n${input.currentSha256}`)
    .digest('hex')

/**
 * Pure reconciliation of one run's observations against the prior source state. Same external id
 * and same sha256 remain idempotent; differing content becomes a durable conflict record carrying
 * both sides as evidence; deletions are marked absent without erasing history. Inbox files keep an
 * append frontier so legitimate ACK appends never become conflicts. Structure is recorded and
 * surfaced as data; nothing here arbitrates semantics.
 */
export const reconcileCoordinationState = (
  priorInput: CoordinationSourceState | null | undefined,
  observation: CoordinationObservation
): CoordinationReconciliation => {
  const prior = validatedPriorState(priorInput)
  const priorFiles = prior === null ? {} : prior.cursor.files
  const observedIds = new Set<string>()
  const files: Record<string, CoordinationCursorFileEntry> = {}
  const newConflicts: CoordinationConflictRecord[] = []

  const ordered = [...observation.files].sort((left, right) =>
    compareUtf8(left.external_id, right.external_id)
  )
  for (const file of ordered) {
    observedIds.add(file.external_id)
    const priorEntry = priorFiles[file.external_id]
    if (priorEntry !== undefined && priorEntry.status === 'present') {
      let reason: CoordinationConflictReason | null = null
      if (file.kind === 'inbox') {
        const prefixHash = createHash('sha256')
          .update(file.bytes.subarray(0, priorEntry.size))
          .digest('hex')
        if (file.size < priorEntry.size || prefixHash !== priorEntry.sha256) {
          reason = 'APPEND_FRONTIER_VIOLATION'
        }
      } else if (file.sha256 !== priorEntry.sha256) {
        reason = 'CONTENT_CHANGED'
      }
      if (reason !== null) {
        newConflicts.push(
          Object.freeze({
            conflict_id: conflictIdentifier({
              externalId: file.external_id,
              reason,
              priorSha256: priorEntry.sha256,
              currentSha256: file.sha256,
            }),
            external_id: file.external_id,
            kind: file.kind,
            reason,
            prior: Object.freeze({
              sha256: priorEntry.sha256,
              size: priorEntry.size,
              observed_at: priorEntry.observed_at,
            }),
            current: Object.freeze({
              sha256: file.sha256,
              size: file.size,
              observed_at: observation.observed_at,
            }),
            detected_at: observation.observed_at,
          })
        )
      }
    }
    files[file.external_id] = Object.freeze({
      status: 'present',
      kind: file.kind,
      sha256: file.sha256,
      size: file.size,
      mtime_ms: file.mtime_ms,
      observed_at: observation.observed_at,
      append_only: file.kind === 'inbox',
    })
  }

  const absent: CoordinationAbsentEntry[] = []
  for (const [externalId, entry] of Object.entries(priorFiles).sort(([left], [right]) =>
    compareUtf8(left, right)
  )) {
    if (observedIds.has(externalId)) continue
    files[externalId] = Object.freeze({ ...entry, status: 'absent' })
    absent.push(
      Object.freeze({
        external_id: externalId,
        kind: entry.kind,
        last_sha256: entry.sha256,
        last_size: entry.size,
        last_observed_at: entry.observed_at,
      })
    )
  }

  const knownConflictIds = new Set(
    prior === null ? [] : prior.conflicts.map((conflict) => conflict.conflict_id)
  )
  const conflicts = [
    ...(prior === null ? [] : prior.conflicts),
    ...newConflicts.filter((conflict) => !knownConflictIds.has(conflict.conflict_id)),
  ].sort((left, right) => compareUtf8(left.conflict_id, right.conflict_id))

  return Object.freeze({
    state: Object.freeze({
      schema_version: 1,
      cursor: Object.freeze({
        schema_version: 1,
        root: observation.root,
        observed_at: observation.observed_at,
        files: Object.freeze(files),
      }),
      conflicts: Object.freeze(conflicts),
    }),
    absent: Object.freeze(absent),
  })
}

/**
 * Reads the coordination mailbox at an explicitly supplied root with the fixed relative allowlist,
 * TOCTOU snapshot discipline, and raw-byte source hashes. This is the root-parametric mechanism;
 * `readCoordinationMailbox` applies the SARA root allowlist on top of it.
 */
export const snapshotCoordinationMailbox = async (
  root: string,
  options?: CoordinationReadOptions
): Promise<CoordinationMailboxReadResult> => {
  if (
    typeof root !== 'string' ||
    root.length === 0 ||
    root.length > MAX_ROOT_CHARS ||
    root.includes('\0') ||
    !isAbsolute(root) ||
    resolve(root) !== root
  ) {
    return deny('ROOT_UNAVAILABLE', 'Mailbox root is not a canonical absolute path')
  }

  let rootDetails: BigIntStats
  try {
    rootDetails = await lstat(root, { bigint: true })
  } catch (error) {
    return deny(
      filesystemErrorCode(error) === 'ENOENT' ? 'ROOT_UNAVAILABLE' : 'FILESYSTEM_ERROR',
      'Mailbox root cannot be inspected'
    )
  }
  if (rootDetails.isSymbolicLink() || !rootDetails.isDirectory()) {
    return deny('ROOT_UNAVAILABLE', 'Mailbox root is not a real directory')
  }

  const observedAt = (options?.now ?? (() => new Date()))().toISOString()

  try {
    const before = await walkMailbox(root)
    const reads: MailboxFileRead[] = []
    for (const snapshot of before.files) {
      reads.push(await readMailboxFile(root, snapshot))
    }
    const after = await walkMailbox(root)
    if (!sameMailboxEnumeration(before, after)) {
      throw new CoordinationReadFailure(
        'SNAPSHOT_UNSTABLE',
        'Coordination mailbox changed while it was read'
      )
    }

    const observations: CoordinationObservedFile[] = []
    const presentRecords: CoordinationPresentRecord[] = []
    const rejectedRecords: CoordinationRejectedRecord[] = []
    for (const read of reads) {
      const { snapshot, outcome } = read
      const size = Number(snapshot.size)
      const externalId = snapshot.external_id
      const path = `${root}/${externalId}`
      if (outcome.status === 'oversize') {
        rejectedRecords.push(
          Object.freeze({
            status: 'rejected',
            external_id: externalId,
            path,
            kind: snapshot.kind,
            sha256: null,
            size,
            reason: 'FILE_TOO_LARGE',
            observed_at: observedAt,
          })
        )
        continue
      }
      observations.push(
        Object.freeze({
          external_id: externalId,
          kind: snapshot.kind,
          sha256: outcome.sha256,
          size,
          mtime_ms: mtimeMilliseconds(snapshot.mtimeNs),
          bytes: outcome.bytes,
        })
      )
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(outcome.bytes)
      } catch {
        rejectedRecords.push(
          Object.freeze({
            status: 'rejected',
            external_id: externalId,
            path,
            kind: snapshot.kind,
            sha256: outcome.sha256,
            size,
            reason: 'NOT_UTF8',
            observed_at: observedAt,
          })
        )
        continue
      }
      presentRecords.push(
        Object.freeze({
          status: 'present',
          external_id: externalId,
          path,
          kind: snapshot.kind,
          sha256: outcome.sha256,
          size,
          mtime_ms: mtimeMilliseconds(snapshot.mtimeNs),
          observed_at: observedAt,
          parsed: parseMailboxFileContent(snapshot.kind, externalId, text),
        })
      )
    }

    const reconciliation = reconcileCoordinationState(options?.priorState ?? null, {
      root,
      observed_at: observedAt,
      files: observations,
    })
    const absentRecords: CoordinationAbsentRecord[] = reconciliation.absent.map((entry) =>
      Object.freeze({
        status: 'absent' as const,
        external_id: entry.external_id,
        path: `${root}/${entry.external_id}`,
        kind: entry.kind,
        last_sha256: entry.last_sha256,
        last_size: entry.last_size,
        last_observed_at: entry.last_observed_at,
      })
    )
    const records = [...presentRecords, ...rejectedRecords, ...absentRecords].sort((left, right) =>
      compareUtf8(left.external_id, right.external_id)
    )

    return Object.freeze({
      ok: true as const,
      root,
      observed_at: observedAt,
      records: Object.freeze(records),
      denied: before.denied,
      state: reconciliation.state,
    })
  } catch (error) {
    if (error instanceof CoordinationReadFailure) {
      return deny(error.code, error.message)
    }
    throw error
  }
}

/**
 * SARA-facing read API. The root must equal the package-owned constant
 * `COORDINATION_MAILBOX_ROOT`; every other input receives the typed `PROJECT_NOT_SARA` denial and
 * is never read. The mailbox is a source that may supplement but never rule; records are evidence.
 */
export const readCoordinationMailbox = async (
  root: unknown,
  options?: CoordinationReadOptions
): Promise<CoordinationMailboxReadResult> => {
  if (
    typeof root !== 'string' ||
    root.length === 0 ||
    root.length > MAX_ROOT_CHARS ||
    root.includes('\0') ||
    !isAbsolute(root) ||
    resolve(root) !== COORDINATION_MAILBOX_ROOT
  ) {
    return deny(
      'PROJECT_NOT_SARA',
      'Coordination mailbox root is not the allowlisted SARA coordination root'
    )
  }
  return snapshotCoordinationMailbox(COORDINATION_MAILBOX_ROOT, options)
}
