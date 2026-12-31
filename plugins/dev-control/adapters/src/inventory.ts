import { isAbsolute, relative, resolve } from 'node:path'

const MAX_WORKTREES = 256
const MAX_PATH_BYTES = 4 * 1024
const MAX_REF_BYTES = 1024
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const MODE = /^[0-7]{6}$/u
const XY = /^[.MTADRCU]{2}$/u
const SUBMODULE = /^(?:N\.\.\.|S[C.][M.][U.])$/u

export const GIT_EXECUTABLE = '/usr/bin/git'
const GIT_READ_ONLY_ARGUMENTS = Object.freeze([
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'core.quotepath=false',
])
export const GIT_WORKTREE_LIST_ARGUMENTS = Object.freeze([
  ...GIT_READ_ONLY_ARGUMENTS,
  'worktree',
  'list',
  '--porcelain',
  '-z',
])
export const GIT_STATUS_ARGUMENTS = Object.freeze([
  ...GIT_READ_ONLY_ARGUMENTS,
  'status',
  '--porcelain=v2',
  '--branch',
  '-z',
  '--untracked-files=normal',
])

export interface LocalGitWorktreeInventoryItem {
  readonly canonicalPath: string
  readonly headOid: string
  readonly branch: string | null
  readonly upstream: string | null
  readonly ahead: number
  readonly behind: number
  readonly dirty: boolean
  readonly lockedReason: string | null
}

export interface LocalGitInventory {
  readonly schemaVersion: 1
  readonly rootKey: string
  readonly canonicalRoot: string
  readonly worktrees: readonly LocalGitWorktreeInventoryItem[]
}

interface WorktreeRecord {
  readonly path: string
  readonly headOid: string
  readonly branchRef: string | null
  readonly lockedReason: string | null
  readonly prunableReason: string | null
}

interface StatusRecord {
  readonly headOid: string
  readonly branch: string | null
  readonly upstream: string | null
  readonly ahead: number
  readonly behind: number
  readonly dirty: boolean
}

export class GitInventoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitInventoryError'
  }
}

const bounded = (value: string, maximum: number, label: string): string => {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > maximum ||
    value.includes('\0') ||
    /[\r\n]/u.test(value)
  ) {
    throw new GitInventoryError(`Git ${label} is invalid`)
  }
  return value
}

const tokens = (output: string): readonly string[] => {
  if (output.length === 0 || !output.endsWith('\0')) {
    throw new GitInventoryError('Git output must be non-empty NUL-delimited data')
  }
  return output.slice(0, -1).split('\0')
}

const canonicalPath = (value: string): string => {
  bounded(value, MAX_PATH_BYTES, 'worktree path')
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw new GitInventoryError('Git worktree path must be canonical and absolute')
  }
  return value
}

const refName = (value: string, label: string): string => {
  bounded(value, MAX_REF_BYTES, label)
  if (
    value === '@' ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.includes('..') ||
    value.includes('@{') ||
    value.includes('//') ||
    value.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock')) ||
    [...value].some((character) => {
      const code = character.codePointAt(0)!
      return code <= 0x20 || code === 0x7f
    }) ||
    /[~^:?*[\]\\]/u.test(value)
  ) {
    throw new GitInventoryError(`Git ${label} is invalid`)
  }
  return value
}

const branchRef = (value: string): string => {
  refName(value, 'branch reference')
  if (!value.startsWith('refs/heads/')) {
    throw new GitInventoryError('Git branch reference is invalid')
  }
  return value
}

export const parseWorktreeList = (output: string): readonly WorktreeRecord[] => {
  const values = tokens(output)
  if (!output.endsWith('\0\0')) {
    throw new GitInventoryError('Git worktree output is missing its final blank record')
  }
  const records: WorktreeRecord[] = []
  let fields: string[] = []
  const finish = () => {
    if (fields.length === 0) return
    const first = fields.shift()
    if (first === undefined || !first.startsWith('worktree ')) {
      throw new GitInventoryError('Git worktree record is missing its path')
    }
    const path = canonicalPath(first.slice('worktree '.length))
    let headOid: string | undefined
    let observedBranch: string | undefined
    let detached = false
    let lockedReason: string | null = null
    let prunableReason: string | null = null
    const seen = new Set<string>()
    for (const field of fields) {
      const separator = field.indexOf(' ')
      const key = separator === -1 ? field : field.slice(0, separator)
      const value = separator === -1 ? null : field.slice(separator + 1)
      if (seen.has(key)) throw new GitInventoryError('Git worktree metadata is duplicated')
      seen.add(key)
      if (key === 'HEAD' && value !== null && OID.test(value)) headOid = value
      else if (key === 'branch' && value !== null) observedBranch = branchRef(value)
      else if (key === 'detached' && value === null) detached = true
      else if (key === 'locked') {
        lockedReason = value === null ? '' : bounded(value, 1000, 'lock reason')
      } else if (key === 'prunable') {
        prunableReason = value === null ? '' : bounded(value, 1000, 'prunable reason')
      } else {
        throw new GitInventoryError('Git worktree metadata is unsupported')
      }
    }
    if (
      headOid === undefined ||
      detached === (observedBranch !== undefined) ||
      records.some((record) => record.path === path)
    ) {
      throw new GitInventoryError('Git worktree identity is inconsistent')
    }
    records.push(
      Object.freeze({
        path,
        headOid,
        branchRef: observedBranch ?? null,
        lockedReason,
        prunableReason,
      })
    )
    fields = []
  }
  for (const token of values) {
    if (token === '') {
      if (fields.length === 0) {
        throw new GitInventoryError('Git worktree output contains an empty record')
      }
      finish()
    } else fields.push(token)
  }
  if (fields.length !== 0) {
    throw new GitInventoryError('Git worktree output is missing its final blank record')
  }
  if (records.length === 0 || records.length > MAX_WORKTREES) {
    throw new GitInventoryError('Git worktree count is invalid')
  }
  return Object.freeze(records)
}

const validateRelativePath = (path: string): void => {
  bounded(path, MAX_PATH_BYTES, 'status path')
  const candidate = resolve('/inventory-root', path)
  const child = relative('/inventory-root', candidate)
  if (isAbsolute(path) || child.startsWith('..') || isAbsolute(child)) {
    throw new GitInventoryError('Git status path escapes its worktree')
  }
}

const statusFields = (
  token: string,
  kind: '1' | '2' | 'u',
  count: number
): { readonly fields: readonly string[]; readonly path: string } => {
  let remainder = token.slice(2)
  const fields: string[] = []
  for (let index = 0; index < count; index += 1) {
    const separator = remainder.indexOf(' ')
    if (separator <= 0) {
      throw new GitInventoryError('Git status record is malformed')
    }
    fields.push(remainder.slice(0, separator))
    remainder = remainder.slice(separator + 1)
  }
  validateRelativePath(remainder)
  if (
    !XY.test(fields[0] ?? '') ||
    !SUBMODULE.test(fields[1] ?? '') ||
    (kind === '1' &&
      (!fields.slice(2, 5).every((field) => MODE.test(field)) ||
        !fields.slice(5, 7).every((field) => OID.test(field)))) ||
    (kind === '2' &&
      (!fields.slice(2, 5).every((field) => MODE.test(field)) ||
        !fields.slice(5, 7).every((field) => OID.test(field)) ||
        !/^[RC](?:100|[1-9]?[0-9])$/u.test(fields[7] ?? ''))) ||
    (kind === 'u' &&
      (!fields.slice(2, 6).every((field) => MODE.test(field)) ||
        !fields.slice(6, 9).every((field) => OID.test(field))))
  ) {
    throw new GitInventoryError('Git status record fields are invalid')
  }
  return Object.freeze({ fields: Object.freeze(fields), path: remainder })
}

export const parseStatus = (output: string): StatusRecord => {
  const seen = new Set<string>()
  let headOid: string | undefined
  let branch: string | null | undefined
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  let dirty = false
  const values = tokens(output)
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index]!
    if (token.startsWith('# branch.')) {
      const separator = token.indexOf(' ', '# branch.'.length)
      if (separator === -1) throw new GitInventoryError('Git branch metadata is malformed')
      const key = token.slice('# branch.'.length, separator)
      const value = token.slice(separator + 1)
      if (seen.has(key)) throw new GitInventoryError('Git branch metadata is duplicated')
      seen.add(key)
      if (key === 'oid' && OID.test(value)) headOid = value
      else if (key === 'head') {
        branch = value === '(detached)' ? null : refName(value, 'branch name')
      } else if (key === 'upstream') upstream = refName(value, 'upstream')
      else if (key === 'ab') {
        const match = /^\+(\d+) -(\d+)$/u.exec(value)
        if (match === null) throw new GitInventoryError('Git ahead/behind metadata is malformed')
        ahead = Number(match[1])
        behind = Number(match[2])
        if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) {
          throw new GitInventoryError('Git ahead/behind metadata exceeds safe bounds')
        }
      } else throw new GitInventoryError('Git branch metadata is unsupported')
      continue
    }
    dirty = true
    if (token.startsWith('1 ')) statusFields(token, '1', 7)
    else if (token.startsWith('2 ')) {
      statusFields(token, '2', 8)
      const originalPath = values[++index]
      if (originalPath === undefined) throw new GitInventoryError('Git rename source is missing')
      validateRelativePath(originalPath)
    } else if (token.startsWith('u ')) statusFields(token, 'u', 9)
    else if (token.startsWith('? ') || token.startsWith('! ')) validateRelativePath(token.slice(2))
    else throw new GitInventoryError('Git status record is unsupported')
  }
  if (
    headOid === undefined ||
    branch === undefined ||
    (upstream === null && seen.has('ab')) ||
    (upstream !== null && !seen.has('ab'))
  ) {
    throw new GitInventoryError('Git branch identity is incomplete')
  }
  return Object.freeze({ headOid, branch, upstream, ahead, behind, dirty })
}

export const bindInventoryItem = (
  worktree: WorktreeRecord,
  status: StatusRecord,
  observedCanonicalPath: string
): LocalGitWorktreeInventoryItem => {
  const expectedBranch = status.branch === null ? null : `refs/heads/${status.branch}`
  if (
    worktree.path !== observedCanonicalPath ||
    worktree.headOid !== status.headOid ||
    worktree.branchRef !== expectedBranch
  ) {
    throw new GitInventoryError('Git worktree identity changed during inventory')
  }
  return Object.freeze({
    canonicalPath: observedCanonicalPath,
    headOid: status.headOid,
    branch: status.branch,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    dirty: status.dirty,
    lockedReason: worktree.lockedReason,
  })
}
