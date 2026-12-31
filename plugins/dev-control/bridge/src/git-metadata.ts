export interface GitWorktreeMetadata {
  readonly path: string
  readonly head: string
  readonly branch: string | null
  readonly bare: boolean
  readonly detached: boolean
  readonly lockedReason: string | null
  readonly prunableReason: string | null
}

export interface GitBranchStatus {
  readonly oid: string | null
  readonly head: string | null
  readonly upstream: string | null
  readonly ahead: number
  readonly behind: number
}

export class GitMetadataParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitMetadataParseError'
  }
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const nulTokens = (output: string): string[] => {
  if (output.length === 0) return []
  if (!output.includes('\0') || !output.endsWith('\0'))
    throw new GitMetadataParseError('NUL-delimited porcelain is required')
  return output.slice(0, -1).split('\0')
}

export function parseWorktreePorcelain(output: string): readonly GitWorktreeMetadata[] {
  const records: string[][] = []
  let current: string[] = []
  for (const token of nulTokens(output)) {
    if (token === '') {
      if (current.length > 0) records.push(current)
      current = []
      continue
    }
    current.push(token)
  }
  if (current.length > 0) records.push(current)
  return records.map((fields) => {
    const first = fields[0]
    if (!first?.startsWith('worktree ') || first.length === 'worktree '.length)
      throw new GitMetadataParseError('Missing worktree path')
    const values = new Map<string, string>(),
      flags = new Set<string>()
    for (const field of fields.slice(1)) {
      const separator = field.indexOf(' ')
      const key = separator === -1 ? field : field.slice(0, separator)
      if (!['HEAD', 'branch', 'bare', 'detached', 'locked', 'prunable'].includes(key))
        throw new GitMetadataParseError('Unknown worktree metadata')
      if (flags.has(key) || values.has(key))
        throw new GitMetadataParseError('Duplicate worktree metadata')
      if (separator === -1) flags.add(key)
      else values.set(key, field.slice(separator + 1))
    }
    const head = values.get('HEAD')
    if (!head || !oid.test(head)) throw new GitMetadataParseError('Invalid HEAD')
    return Object.freeze({
      path: first.slice('worktree '.length),
      head,
      branch: values.get('branch') ?? null,
      bare: flags.has('bare'),
      detached: flags.has('detached'),
      lockedReason: values.get('locked') ?? (flags.has('locked') ? '' : null),
      prunableReason: values.get('prunable') ?? (flags.has('prunable') ? '' : null),
    })
  })
}

export function parseGitStatusBranchPorcelainV2(output: string): GitBranchStatus {
  const result = {
    oid: null as string | null,
    head: null as string | null,
    upstream: null as string | null,
    ahead: 0,
    behind: 0,
  }
  const seen = new Set<string>()
  for (const token of nulTokens(output)) {
    if (!token.startsWith('# branch.')) continue
    const payload = token.slice('# branch.'.length),
      separator = payload.indexOf(' ')
    if (separator === -1) throw new GitMetadataParseError('Invalid branch metadata')
    const key = payload.slice(0, separator),
      value = payload.slice(separator + 1)
    if (!['oid', 'head', 'upstream', 'ab'].includes(key))
      throw new GitMetadataParseError('Unknown branch metadata')
    if (seen.has(key)) throw new GitMetadataParseError('Duplicate branch metadata')
    seen.add(key)
    if (key === 'oid') {
      if (value !== '(initial)' && !oid.test(value)) throw new GitMetadataParseError('Invalid OID')
      result.oid = value === '(initial)' ? null : value
    } else if (key === 'head') result.head = value === '(detached)' ? null : value
    else if (key === 'upstream') result.upstream = value
    else {
      const match = /^\+(\d+) -(\d+)$/u.exec(value)
      if (!match) throw new GitMetadataParseError('Invalid ahead/behind metadata')
      result.ahead = Number(match[1])
      result.behind = Number(match[2])
      if (!Number.isSafeInteger(result.ahead) || !Number.isSafeInteger(result.behind))
        throw new GitMetadataParseError('Ahead/behind overflow')
    }
  }
  return Object.freeze(result)
}
