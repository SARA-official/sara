import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  COORDINATION_MAILBOX_ROOT,
  classifyCoordinationExternalId,
  readCoordinationMailbox,
  reconcileCoordinationState,
  sameMailboxEnumeration,
  snapshotCoordinationMailbox,
  type CoordinationAbsentRecord,
  type CoordinationFileKind,
  type CoordinationFileRecord,
  type CoordinationMailboxReadDenied,
  type CoordinationMailboxReadSuccess,
  type CoordinationObservedFile,
  type CoordinationPresentRecord,
  type CoordinationSourceState,
  type MailboxEnumeration,
} from '../src/coordination.js'

const FIXED_NOW = '2026-08-15T12:00:00.000Z'
const LATER_NOW = '2026-08-15T13:00:00.000Z'
const fixedNow = (iso: string) => () => new Date(iso)

const makeFixtureRoot = (): string => mkdtempSync(join(tmpdir(), 'sara-dev-control-coordination-'))

const writeFixture = (root: string, relative: string, content: string | Uint8Array): void => {
  mkdirSync(dirname(join(root, relative)), { recursive: true })
  writeFileSync(join(root, relative), content)
}

const sha256Hex = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex')

const readSnapshot = async (
  root: string,
  options?: { priorState?: CoordinationSourceState | null; now?: () => Date }
): Promise<CoordinationMailboxReadSuccess> => {
  const result = await snapshotCoordinationMailbox(root, options)
  if (!result.ok) {
    throw new Error(`Expected a successful mailbox read but was denied: ${result.reason}`)
  }
  return result
}

const readDenial = async (root: string): Promise<CoordinationMailboxReadDenied> => {
  const result = await snapshotCoordinationMailbox(root)
  if (result.ok) throw new Error('Expected a denied mailbox read but it succeeded')
  return result
}

const recordByStatus = <Status extends CoordinationFileRecord['status']>(
  records: readonly CoordinationFileRecord[],
  status: Status
): readonly Extract<CoordinationFileRecord, { status: Status }>[] =>
  records.filter(
    (record): record is Extract<CoordinationFileRecord, { status: Status }> =>
      record.status === status
  )

const presentRecord = (
  records: readonly CoordinationFileRecord[],
  externalId: string
): CoordinationPresentRecord => {
  const record = records.find((candidate) => candidate.external_id === externalId)
  if (record === undefined || record.status !== 'present') {
    throw new Error(`Expected present record for ${externalId}`)
  }
  return record
}

/** Read-only evidence of a tree: every relative file with its hash, size, mode, and mtime. */
const treeEvidence = (
  root: string
): Map<string, { sha256: string; size: bigint; mode: bigint; mtimeNs: bigint }> => {
  const evidence = new Map<
    string,
    { sha256: string; size: bigint; mode: bigint; mtimeNs: bigint }
  >()
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name)
      const relative = prefix === '' ? name : `${prefix}/${name}`
      const details = lstatSync(absolute, { bigint: true })
      if (details.isDirectory()) {
        walk(absolute, relative)
        continue
      }
      if (!details.isFile()) continue
      evidence.set(relative, {
        sha256: sha256Hex(readFileSync(absolute)),
        size: details.size,
        mode: details.mode,
        mtimeNs: details.mtimeNs,
      })
    }
  }
  walk(root, '')
  return evidence
}

const buildStandardMailbox = (root: string): void => {
  writeFixture(root, 'README.md', '# Cross-Orchestrator Coordination Mailbox\n\nProtocol text.\n')
  writeFixture(
    root,
    'BROADCAST-resume-2026-08-14.md',
    '# Resume\n\nFull speed ahead — vollständig.\n'
  )
  writeFixture(
    root,
    'inbox/codex-au.md',
    'FROM: dev-orchestrator\n' +
      'TO: codex-au\n' +
      'RE: ruling\n' +
      'DATE: 2026-08-14T13:11:00Z\n' +
      '\n' +
      'Ruling text with umlauts ä ö ü and em-dash —.\n' +
      'ACK 2026-08-14T13:11Z — codex-au received the ruling.\n' +
      'UPDATE 2026-08-15T00:00:14Z codex-au: progress made.\n' +
      '## Follow-up\n' +
      'REPORT 2026-08-15T09:30Z : done\n' +
      '%%% a line that is odd and must not reject the file\n'
  )
  writeFixture(
    root,
    'outbox/codex-au-20260814T073900Z.md',
    'FROM: codex-au\nTO: dev-orchestrator\nRE: probe\nDATE: 2026-08-14T07:39:00Z\n\nBody text.\n'
  )
  writeFixture(
    root,
    'outbox/codex-doctor-20260814T064432Z.json',
    '{\n  "schemaVersion": 1,\n  "overallStatus": "warning"\n}\n'
  )
  writeFixture(
    root,
    'sessions/_TEMPLATE.md',
    '# session: <name>\nharness: claude-code | codex-cli | other\ntmux: <tmux session name, or "none">\n\nOptional free-form notes below the header.\n'
  )
  writeFixture(
    root,
    'sessions/codex-au.md',
    '# session: codex-au\n' +
      'status: active\n' +
      'harness: codex-cli\n' +
      'tmux: a0826\n' +
      'cwd: /srv/sara/worktrees/au\n' +
      'branch: feat/au\n' +
      'scope: AU slice, with commas, `backticks`\n' +
      'owns: feat/au, /srv/sara/worktrees/au/**\n' +
      'last_seen: 2026-08-15T05:35:00Z\n' +
      'progress: 100% · 8/8 done · next: review · open: 0\n' +
      'progress_note: Done — vollständig.\n' +
      '\n' +
      'Free-form notes: prose with a colon: not a header.\n'
  )
}

const STANDARD_EXTERNAL_IDS = [
  'BROADCAST-resume-2026-08-14.md',
  'README.md',
  'inbox/codex-au.md',
  'outbox/codex-au-20260814T073900Z.md',
  'outbox/codex-doctor-20260814T064432Z.json',
  'sessions/_TEMPLATE.md',
  'sessions/codex-au.md',
]

describe('DEV-506 non-SARA denial', () => {
  it('denies every root that is not the allowlisted SARA coordination root', async () => {
    const fixtureRoot = makeFixtureRoot()
    try {
      buildStandardMailbox(fixtureRoot)
      const candidates: unknown[] = [
        fixtureRoot,
        '/tmp',
        '/',
        '/srv/sara',
        '/srv/sara/.coordination-backup',
        '/srv/sara/.coordination/../sara',
        'relative/path',
        42,
        null,
        undefined,
      ]
      for (const candidate of candidates) {
        const result = await readCoordinationMailbox(candidate)
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.reason).toBe('PROJECT_NOT_SARA')
          expect(result.detail.length).toBeGreaterThan(0)
        }
      }
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it('fixes the allowlisted root as the package-owned constant', () => {
    expect(COORDINATION_MAILBOX_ROOT).toBe('/srv/sara/.coordination')
  })

  it('denies a missing or non-directory allowlisted-mechanism root with a typed reason', async () => {
    const fixtureRoot = makeFixtureRoot()
    try {
      expect((await readDenial(join(fixtureRoot, 'missing'))).reason).toBe('ROOT_UNAVAILABLE')
      writeFixture(fixtureRoot, 'plain-file', 'not a directory\n')
      expect((await readDenial(join(fixtureRoot, 'plain-file'))).reason).toBe('ROOT_UNAVAILABLE')
      expect((await readDenial('relative/root')).reason).toBe('ROOT_UNAVAILABLE')
      expect((await readDenial('/root/../root/./mailbox/')).reason).toBe('ROOT_UNAVAILABLE')
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})

describe('DEV-506 allowlist', () => {
  it('reads only allowlisted relative paths and denies everything else with typed reasons', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      writeFixture(root, 'AUTHORIZATIONS-2026-08-16-night.md', 'not a broadcast\n')
      writeFixture(root, 'agent0826-final-scrollback.txt', 'scrollback\n')
      writeFixture(root, 'qwen-token-ledger.tsv', 'a\tb\n')
      writeFixture(root, '.sweep-seen-runs', 'hidden\n')
      writeFixture(root, '.hidden.md', 'hidden md\n')
      writeFixture(root, 'bin/runner.sh', '#!/bin/sh\n')
      writeFixture(root, 'qwen-extensions/nested/message.md', 'nested md\n')
      writeFixture(root, 'inbox/notes.txt', 'wrong extension\n')
      writeFixture(root, 'inbox/.dotfile.md', 'dotfile\n')
      writeFixture(root, 'inbox/foo..md', 'double dot name\n')
      writeFixture(root, 'outbox/nested/deep.md', 'nested outbox\n')
      writeFixture(root, 'sessions/sub/card.md', 'nested session\n')
      writeFixture(root, 'sessions/card.tsv', 'wrong extension\n')
      writeFixture(root, 'BROADCAST-.md', 'empty broadcast stem\n')
      writeFixture(root, 'broadcast-lowercase-2026-08-15.md', 'wrong case\n')
      symlinkSync(join(root, 'README.md'), join(root, 'inbox/link.md'))
      symlinkSync(join(root, 'outbox'), join(root, 'mirror'))
      symlinkSync(join(root, 'sessions'), join(root, 'sessions-link'))
      writeFixture(root, 'sessions/extra-card.md', '# session: extra\nharness: other\n')

      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      expect(result.records.map((record) => record.external_id)).toEqual(
        [...STANDARD_EXTERNAL_IDS, 'sessions/extra-card.md'].sort()
      )
      const denied = result.denied.map((entry) => `${entry.reason}:${entry.path}`)
      expect(denied).toEqual([
        'NOT_ALLOWLISTED:.hidden.md',
        'NOT_ALLOWLISTED:.sweep-seen-runs',
        'NOT_ALLOWLISTED:AUTHORIZATIONS-2026-08-16-night.md',
        'NOT_ALLOWLISTED:BROADCAST-.md',
        'NOT_ALLOWLISTED:agent0826-final-scrollback.txt',
        'NOT_ALLOWLISTED:bin',
        'NOT_ALLOWLISTED:broadcast-lowercase-2026-08-15.md',
        'NOT_ALLOWLISTED:inbox/.dotfile.md',
        'NOT_ALLOWLISTED:inbox/foo..md',
        'SYMLINK:inbox/link.md',
        'NOT_ALLOWLISTED:inbox/notes.txt',
        'NOT_ALLOWLISTED:mirror',
        'NOT_ALLOWLISTED:outbox/nested',
        'NOT_ALLOWLISTED:qwen-extensions',
        'NOT_ALLOWLISTED:qwen-token-ledger.tsv',
        'NOT_ALLOWLISTED:sessions-link',
        'NOT_ALLOWLISTED:sessions/card.tsv',
        'NOT_ALLOWLISTED:sessions/sub',
      ])
      const target = readFileSync(join(root, 'README.md'), 'utf8')
      expect(presentRecord(result.records, 'README.md').sha256).toBe(sha256Hex(target))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects symlinked allowlisted directories and never follows them', async () => {
    const root = makeFixtureRoot()
    try {
      writeFixture(root, 'README.md', 'protocol\n')
      writeFixture(root, 'real-store/evil.md', 'must never be read\n')
      symlinkSync(join(root, 'real-store'), join(root, 'inbox'))
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      expect(result.records.map((record) => record.external_id)).toEqual(['README.md'])
      expect(result.denied).toEqual([
        { path: 'inbox', reason: 'SYMLINK' },
        { path: 'real-store', reason: 'NOT_ALLOWLISTED' },
      ])
      expect(readFileSync(join(root, 'real-store/evil.md'), 'utf8')).toBe('must never be read\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('classifies external ids exactly as the enumeration allowlist does', () => {
    const expectations: readonly [string, CoordinationFileKind | null][] = [
      ['README.md', 'protocol'],
      ['BROADCAST-ci-outage-2026-08-14.md', 'protocol'],
      ['BROADCAST-.md', null],
      ['broadcast-x.md', null],
      ['inbox/session.md', 'inbox'],
      ['inbox/session.json', null],
      ['outbox/message.md', 'outbox'],
      ['outbox/message.json', 'outbox'],
      ['sessions/card.md', 'session_card'],
      ['sessions/card.json', null],
      ['sessions/_TEMPLATE.md', 'session_card'],
      ['inbox/.hidden.md', null],
      ['inbox/a/b.md', null],
      ['../evil.md', null],
      ['inbox/../evil.md', null],
      ['AUTHORIZATIONS-2026-08-16-night.md', null],
    ]
    for (const [externalId, kind] of expectations) {
      expect(classifyCoordinationExternalId(externalId)).toBe(kind)
    }
  })
})

describe('DEV-506 source hash', () => {
  it('records raw-byte sha256, exact size, stable external ids, and a JSON-safe cursor', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      for (const externalId of STANDARD_EXTERNAL_IDS) {
        const record = presentRecord(result.records, externalId)
        const bytes = readFileSync(join(root, externalId))
        expect(record.sha256).toBe(sha256Hex(bytes))
        expect(record.size).toBe(bytes.byteLength)
        expect(record.path).toBe(join(root, externalId))
        expect(record.observed_at).toBe(FIXED_NOW)
        const cursorEntry = result.state.cursor.files[externalId]
        expect(cursorEntry?.sha256).toBe(record.sha256)
        expect(cursorEntry?.size).toBe(record.size)
      }
      const serialized = JSON.stringify(result.state)
      expect(JSON.parse(serialized)).toEqual(result.state)
      expect(result.state.cursor.schema_version).toBe(1)
      expect(result.state.schema_version).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('hashes raw bytes without normalization, including CRLF and Unicode content', async () => {
    const root = makeFixtureRoot()
    try {
      const crlf = 'FROM: a\r\nTO: b\r\n\r\nGrüße — mit CRLF.\r\n'
      writeFixture(root, 'inbox/crlf.md', crlf)
      writeFixture(root, 'README.md', 'protocol\n')
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const record = presentRecord(result.records, 'inbox/crlf.md')
      expect(record.sha256).toBe(sha256Hex(Buffer.from(crlf, 'utf8')))
      expect(record.size).toBe(Buffer.byteLength(crlf, 'utf8'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('DEV-506 measured mailbox formats', () => {
  it('parses inbox ACK/UPDATE/REPORT lines leniently without rejecting odd lines', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const record = presentRecord(result.records, 'inbox/codex-au.md')
      expect(record.parsed.type).toBe('inbox')
      if (record.parsed.type !== 'inbox') throw new Error('unreachable')
      expect(record.parsed.line_count).toBe(11)
      expect(record.parsed.truncated).toBe(false)
      expect(record.parsed.ack_lines).toEqual([
        {
          line: 7,
          kind: 'ACK',
          timestamp: '2026-08-14T13:11Z',
          rest: '— codex-au received the ruling.',
        },
        {
          line: 8,
          kind: 'UPDATE',
          timestamp: '2026-08-15T00:00:14Z',
          rest: 'codex-au: progress made.',
        },
        { line: 10, kind: 'REPORT', timestamp: '2026-08-15T09:30Z', rest: ': done' },
      ])
      expect(record.parsed.headings).toEqual([{ line: 9, level: 2, text: 'Follow-up' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('parses outbox markdown headers, json validity, and the 21-digit-stamp naming', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      writeFixture(
        root,
        'outbox/codex-notify-20260815T005746243241722.md',
        'TO: dev-orchestrator\n\nNotify body.\n'
      )
      writeFixture(root, 'outbox/corrupt-20260814T064433Z.json', '{ "schemaVersion": 1,\n')
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })

      const markdown = presentRecord(result.records, 'outbox/codex-au-20260814T073900Z.md')
      expect(markdown.parsed.type).toBe('outbox_message')
      if (markdown.parsed.type !== 'outbox_message') throw new Error('unreachable')
      expect(markdown.parsed.format).toBe('markdown')
      expect(markdown.parsed.headers).toEqual({
        FROM: 'codex-au',
        TO: 'dev-orchestrator',
        RE: 'probe',
        DATE: '2026-08-14T07:39:00Z',
      })
      expect(markdown.parsed.body_line_count).toBe(2)
      expect(markdown.parsed.json_valid).toBeNull()

      const json = presentRecord(result.records, 'outbox/codex-doctor-20260814T064432Z.json')
      if (json.parsed.type !== 'outbox_message') throw new Error('unreachable')
      expect(json.parsed.format).toBe('json')
      expect(json.parsed.json_valid).toBe(true)

      const stamped = presentRecord(
        result.records,
        'outbox/codex-notify-20260815T005746243241722.md'
      )
      if (stamped.parsed.type !== 'outbox_message') throw new Error('unreachable')
      expect(stamped.parsed.headers).toEqual({ TO: 'dev-orchestrator' })

      const corrupt = presentRecord(result.records, 'outbox/corrupt-20260814T064433Z.json')
      if (corrupt.parsed.type !== 'outbox_message') throw new Error('unreachable')
      expect(corrupt.parsed.json_valid).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('parses session cards flat headers and treats _TEMPLATE.md like any file', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })

      const card = presentRecord(result.records, 'sessions/codex-au.md')
      expect(card.parsed.type).toBe('session_card')
      if (card.parsed.type !== 'session_card') throw new Error('unreachable')
      expect(card.parsed.name).toBe('codex-au')
      expect(card.parsed.headers.harness).toBe('codex-cli')
      expect(card.parsed.headers.scope).toBe('AU slice, with commas, `backticks`')
      expect(card.parsed.headers.progress).toBe('100% · 8/8 done · next: review · open: 0')
      expect(card.parsed.headers.progress_note).toBe('Done — vollständig.')
      expect(Object.keys(card.parsed.headers)).toEqual([
        'status',
        'harness',
        'tmux',
        'cwd',
        'branch',
        'scope',
        'owns',
        'last_seen',
        'progress',
        'progress_note',
      ])
      expect(card.parsed.body_line_count).toBe(2)

      const template = presentRecord(result.records, 'sessions/_TEMPLATE.md')
      if (template.parsed.type !== 'session_card') throw new Error('unreachable')
      expect(template.parsed.name).toBe('<name>')
      expect(template.parsed.headers.tmux).toBe('<tmux session name, or "none">')

      const protocol = presentRecord(result.records, 'README.md')
      expect(protocol.parsed).toEqual({
        type: 'protocol_document',
        line_count: 3,
        truncated: false,
      })
      const broadcast = presentRecord(result.records, 'BROADCAST-resume-2026-08-14.md')
      expect(broadcast.parsed.type).toBe('protocol_document')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects oversized files and non-UTF-8 bytes with typed reasons and no torn state', async () => {
    const root = makeFixtureRoot()
    try {
      writeFixture(root, 'README.md', 'protocol\n')
      writeFixture(root, 'inbox/huge.md', Buffer.alloc(256 * 1024 + 1, 0x61))
      writeFixture(root, 'inbox/binary.md', new Uint8Array([0xff, 0xfe, 0x41, 0x0a]))
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })

      const rejected = recordByStatus(result.records, 'rejected')
      expect(rejected.map((record) => `${record.reason}:${record.external_id}`).sort()).toEqual([
        'FILE_TOO_LARGE:inbox/huge.md',
        'NOT_UTF8:inbox/binary.md',
      ])
      const oversize = rejected[0]!.reason === 'FILE_TOO_LARGE' ? rejected[0] : rejected[1]!
      expect(oversize.sha256).toBeNull()
      expect(oversize.size).toBe(256 * 1024 + 1)
      const binary = rejected.find((record) => record.external_id === 'inbox/binary.md')!
      expect(binary.sha256).toBe(sha256Hex(new Uint8Array([0xff, 0xfe, 0x41, 0x0a])))
      const oversizeEntry = result.state.cursor.files['inbox/huge.md']
      expect(oversizeEntry).toBeUndefined()
      const binaryEntry = result.state.cursor.files['inbox/binary.md']
      expect(binaryEntry?.sha256).toBe(binary.sha256)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('parses an empty mailbox and an empty file without denial', async () => {
    const root = makeFixtureRoot()
    try {
      const empty = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      expect(empty.records).toEqual([])
      expect(empty.denied).toEqual([])
      expect(empty.state.conflicts).toEqual([])

      writeFixture(root, 'inbox/empty.md', '')
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const record = presentRecord(result.records, 'inbox/empty.md')
      if (record.parsed.type !== 'inbox') throw new Error('unreachable')
      expect(record.parsed.line_count).toBe(0)
      expect(record.sha256).toBe(sha256Hex(''))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('DEV-506 conflict policy', () => {
  it('is idempotent for identical content across runs and never invents conflicts', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const second = await readSnapshot(root, {
        priorState: first.state,
        now: fixedNow(LATER_NOW),
      })
      expect(second.state.conflicts).toEqual([])
      expect(second.records.map((record) => record.external_id)).toEqual(
        first.records.map((record) => record.external_id)
      )
      for (const externalId of STANDARD_EXTERNAL_IDS) {
        expect(second.state.cursor.files[externalId]?.sha256).toBe(
          first.state.cursor.files[externalId]?.sha256
        )
      }
      expect(second.records).toEqual(
        first.records.map((record) => ({ ...record, observed_at: LATER_NOW }))
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('records a durable CONTENT_CHANGED conflict with both sides when a file changes', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const priorSha = first.state.cursor.files['outbox/codex-au-20260814T073900Z.md']!.sha256
      writeFixture(
        root,
        'outbox/codex-au-20260814T073900Z.md',
        'FROM: codex-au\n\nRewritten in place.\n'
      )
      const second = await readSnapshot(root, { priorState: first.state, now: fixedNow(LATER_NOW) })
      expect(second.state.conflicts).toHaveLength(1)
      const conflict = second.state.conflicts[0]!
      expect(conflict).toMatchObject({
        external_id: 'outbox/codex-au-20260814T073900Z.md',
        kind: 'outbox',
        reason: 'CONTENT_CHANGED',
        prior: { sha256: priorSha, observed_at: FIXED_NOW },
        current: { observed_at: LATER_NOW },
        detected_at: LATER_NOW,
      })
      expect(conflict.current.sha256).toBe(sha256Hex('FROM: codex-au\n\nRewritten in place.\n'))
      expect(conflict.conflict_id).toMatch(/^[0-9a-f]{64}$/u)

      const third = await readSnapshot(root, { priorState: second.state, now: fixedNow(LATER_NOW) })
      expect(third.state.conflicts).toEqual(second.state.conflicts)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps an inbox append frontier so exact appends are idempotent and new tails are visible', async () => {
    const root = makeFixtureRoot()
    try {
      writeFixture(root, 'inbox/qwen-task.md', 'ACK 2026-08-15T21:34:12Z qwen-task: starting.\n')
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      writeFixture(
        root,
        'inbox/qwen-task.md',
        'ACK 2026-08-15T21:34:12Z qwen-task: starting.\nUPDATE 2026-08-15T21:40:00Z qwen-task: still going.\n'
      )
      const second = await readSnapshot(root, { priorState: first.state, now: fixedNow(LATER_NOW) })
      expect(second.state.conflicts).toEqual([])
      const record = presentRecord(second.records, 'inbox/qwen-task.md')
      if (record.parsed.type !== 'inbox') throw new Error('unreachable')
      expect(record.parsed.ack_lines.map((line) => line.kind)).toEqual(['ACK', 'UPDATE'])
      const entry = second.state.cursor.files['inbox/qwen-task.md']!
      expect(entry.append_only).toBe(true)
      expect(entry.sha256).toBe(record.sha256)
      expect(entry.size).toBe(record.size)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('records APPEND_FRONTIER_VIOLATION for middle edits and truncation of inbox files', async () => {
    const root = makeFixtureRoot()
    try {
      writeFixture(root, 'inbox/watched.md', 'line one\nline two\nline three\n')
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })

      writeFixture(root, 'inbox/watched.md', 'line one\nline TWO edited\nline three\n')
      const edited = await readSnapshot(root, { priorState: first.state, now: fixedNow(LATER_NOW) })
      expect(edited.state.conflicts).toHaveLength(1)
      expect(edited.state.conflicts[0]!.reason).toBe('APPEND_FRONTIER_VIOLATION')

      writeFixture(root, 'inbox/watched.md', 'line one\n')
      const truncated = await readSnapshot(root, {
        priorState: edited.state,
        now: fixedNow('2026-08-15T14:00:00.000Z'),
      })
      expect(truncated.state.conflicts).toHaveLength(2)
      expect(truncated.state.conflicts.map((conflict) => conflict.reason)).toEqual([
        'APPEND_FRONTIER_VIOLATION',
        'APPEND_FRONTIER_VIOLATION',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('marks deleted files absent without erasing history and accepts reappearance as new', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      rmSync(join(root, 'sessions/codex-au.md'))
      const second = await readSnapshot(root, { priorState: first.state, now: fixedNow(LATER_NOW) })
      const absent = recordByStatus(second.records, 'absent')
      expect(absent).toHaveLength(1)
      const absentRecord = absent[0]! as CoordinationAbsentRecord
      expect(absentRecord.external_id).toBe('sessions/codex-au.md')
      expect(absentRecord.last_sha256).toBe(
        first.state.cursor.files['sessions/codex-au.md']!.sha256
      )
      expect(absentRecord.last_observed_at).toBe(FIXED_NOW)
      expect(second.state.cursor.files['sessions/codex-au.md']!.status).toBe('absent')
      expect(second.state.conflicts).toEqual([])

      writeFixture(root, 'sessions/codex-au.md', '# session: codex-au\nharness: codex-cli\n')
      const third = await readSnapshot(root, { priorState: second.state, now: fixedNow(LATER_NOW) })
      expect(recordByStatus(third.records, 'absent')).toEqual([])
      expect(third.state.cursor.files['sessions/codex-au.md']!.status).toBe('present')
      expect(third.state.conflicts).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reconciles purely over prior cursor state without touching the filesystem', () => {
    const observedAt = FIXED_NOW
    const file = (
      externalId: string,
      kind: CoordinationFileKind,
      content: string
    ): CoordinationObservedFile =>
      Object.freeze({
        external_id: externalId,
        kind,
        sha256: sha256Hex(content),
        size: Buffer.byteLength(content, 'utf8'),
        mtime_ms: 1_755_000_000_000,
        bytes: Buffer.from(content, 'utf8'),
      })

    const baseline = reconcileCoordinationState(null, {
      root: '/fixture',
      observed_at: observedAt,
      files: [file('outbox/a.md', 'outbox', 'one\n'), file('inbox/log.md', 'inbox', 'first\n')],
    })
    expect(baseline.state.conflicts).toEqual([])
    expect(baseline.absent).toEqual([])

    const unchanged = reconcileCoordinationState(baseline.state, {
      root: '/fixture',
      observed_at: LATER_NOW,
      files: [file('outbox/a.md', 'outbox', 'one\n'), file('inbox/log.md', 'inbox', 'first\n')],
    })
    expect(unchanged.state.conflicts).toEqual([])

    const changed = reconcileCoordinationState(unchanged.state, {
      root: '/fixture',
      observed_at: LATER_NOW,
      files: [
        file('outbox/a.md', 'outbox', 'two\n'),
        file('inbox/log.md', 'inbox', 'first\nmore\n'),
      ],
    })
    expect(changed.state.conflicts).toHaveLength(1)
    expect(changed.state.conflicts[0]).toMatchObject({
      external_id: 'outbox/a.md',
      reason: 'CONTENT_CHANGED',
    })
    const inboxEntry = changed.state.cursor.files['inbox/log.md']!
    expect(inboxEntry.sha256).toBe(sha256Hex('first\nmore\n'))

    const violating = reconcileCoordinationState(changed.state, {
      root: '/fixture',
      observed_at: LATER_NOW,
      files: [file('outbox/a.md', 'outbox', 'two\n'), file('inbox/log.md', 'inbox', 'replaced\n')],
    })
    expect(violating.state.conflicts).toHaveLength(2)
    expect(violating.state.conflicts.map((conflict) => conflict.reason).sort()).toEqual([
      'APPEND_FRONTIER_VIOLATION',
      'CONTENT_CHANGED',
    ])

    const missing = reconcileCoordinationState(violating.state, {
      root: '/fixture',
      observed_at: LATER_NOW,
      files: [file('outbox/a.md', 'outbox', 'two\n')],
    })
    expect(missing.absent).toEqual([
      {
        external_id: 'inbox/log.md',
        kind: 'inbox',
        last_sha256: sha256Hex('replaced\n'),
        last_size: Buffer.byteLength('replaced\n', 'utf8'),
        last_observed_at: LATER_NOW,
      },
    ])
    expect(missing.state.cursor.files['inbox/log.md']!.status).toBe('absent')
  })

  it('rejects malformed prior states instead of silently trusting them', () => {
    const observation = {
      root: '/fixture',
      observed_at: FIXED_NOW,
      files: [] as readonly CoordinationObservedFile[],
    }
    const badStates: unknown[] = [
      {
        schema_version: 2,
        cursor: { schema_version: 1, root: '/fixture', observed_at: FIXED_NOW, files: {} },
        conflicts: [],
      },
      { schema_version: 1, cursor: null, conflicts: [] },
      {
        schema_version: 1,
        cursor: {
          schema_version: 1,
          root: '/fixture',
          observed_at: FIXED_NOW,
          files: {
            '../evil.md': {
              status: 'present',
              kind: 'inbox',
              sha256: 'a'.repeat(64),
              size: 1,
              mtime_ms: 0,
              observed_at: FIXED_NOW,
              append_only: true,
            },
          },
        },
        conflicts: [],
      },
      {
        schema_version: 1,
        cursor: {
          schema_version: 1,
          root: '/fixture',
          observed_at: FIXED_NOW,
          files: {
            'inbox/a.md': {
              status: 'present',
              kind: 'inbox',
              sha256: 'nothex',
              size: 1,
              mtime_ms: 0,
              observed_at: FIXED_NOW,
              append_only: true,
            },
          },
        },
        conflicts: [],
      },
      {
        schema_version: 1,
        cursor: { schema_version: 1, root: '/fixture', observed_at: FIXED_NOW, files: {} },
        conflicts: [{ conflict_id: 'x' }],
      },
    ]
    for (const bad of badStates) {
      expect(() => reconcileCoordinationState(bad as CoordinationSourceState, observation)).toThrow(
        'Coordination prior state is invalid'
      )
    }
  })
})

describe('DEV-506 snapshot stability comparator', () => {
  const enumeration = (): MailboxEnumeration =>
    Object.freeze({
      rootDev: 1n,
      rootIno: 2n,
      directories: Object.freeze([Object.freeze({ segment: 'inbox', dev: 1n, ino: 3n })]),
      files: Object.freeze([
        Object.freeze({
          external_id: 'inbox/a.md',
          kind: 'inbox' as const,
          dev: 1n,
          ino: 4n,
          mode: 0o100644n,
          uid: 0n,
          nlink: 1n,
          size: 10n,
          mtimeNs: 1n,
          ctimeNs: 1n,
        }),
      ]),
      denied: Object.freeze([Object.freeze({ path: 'bin', reason: 'NOT_ALLOWLISTED' as const })]),
    })

  it('accepts identical enumerations and detects every field difference', () => {
    const base = enumeration()
    expect(sameMailboxEnumeration(base, enumeration())).toBe(true)
    expect(sameMailboxEnumeration(base, { ...enumeration(), rootIno: 9n })).toBe(false)
    expect(
      sameMailboxEnumeration(base, {
        ...enumeration(),
        directories: Object.freeze([Object.freeze({ segment: 'inbox', dev: 1n, ino: 99n })]),
      })
    ).toBe(false)
    expect(
      sameMailboxEnumeration(base, {
        ...enumeration(),
        files: Object.freeze([Object.freeze({ ...enumeration().files[0]!, size: 11n })]),
      })
    ).toBe(false)
    expect(
      sameMailboxEnumeration(base, {
        ...enumeration(),
        files: Object.freeze([Object.freeze({ ...enumeration().files[0]!, ino: 44n })]),
      })
    ).toBe(false)
    expect(
      sameMailboxEnumeration(base, {
        ...enumeration(),
        denied: Object.freeze([Object.freeze({ path: 'bin', reason: 'SYMLINK' as const })]),
      })
    ).toBe(false)
    expect(sameMailboxEnumeration(base, { ...enumeration(), files: Object.freeze([]) })).toBe(false)
  })
})

describe('DEV-506 read-only proof', () => {
  it('leaves the source tree bit-identical: same files, hashes, mtimes, and no new files', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      writeFixture(root, 'bin/never-read.sh', '#!/bin/sh\necho denied\n')
      const before = treeEvidence(root)

      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const second = await readSnapshot(root, {
        priorState: first.state,
        now: fixedNow(LATER_NOW),
      })

      const after = treeEvidence(root)
      expect([...after.keys()]).toEqual([...before.keys()])
      expect(after).toEqual(before)
      expect(second.state.conflicts).toEqual([])
      expect(first.records.length).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('returns deeply frozen records, denied entries, and state', async () => {
    const root = makeFixtureRoot()
    try {
      buildStandardMailbox(root)
      writeFixture(root, 'stray.txt', 'denied\n')
      const result = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      expect(Object.isFrozen(result)).toBe(true)
      expect(Object.isFrozen(result.records)).toBe(true)
      for (const record of result.records) {
        expect(Object.isFrozen(record)).toBe(true)
      }
      expect(Object.isFrozen(result.denied)).toBe(true)
      for (const denied of result.denied) expect(Object.isFrozen(denied)).toBe(true)
      expect(Object.isFrozen(result.state)).toBe(true)
      expect(Object.isFrozen(result.state.cursor)).toBe(true)
      expect(Object.isFrozen(result.state.cursor.files)).toBe(true)
      expect(Object.isFrozen(result.state.conflicts)).toBe(true)
      const present = recordByStatus(result.records, 'present')
      for (const record of present) {
        expect(Object.isFrozen((record as CoordinationPresentRecord).parsed)).toBe(true)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not depend on file mtimes for identity and stays idempotent when only mtimes move', async () => {
    const root = makeFixtureRoot()
    try {
      writeFixture(root, 'inbox/stable.md', 'ACK 2026-08-15T21:34:12Z stable: content.\n')
      const first = await readSnapshot(root, { now: fixedNow(FIXED_NOW) })
      const target = join(root, 'inbox/stable.md')
      utimesSync(target, new Date('2026-08-14T00:00:00Z'), new Date('2026-08-14T00:00:00Z'))
      const second = await readSnapshot(root, { priorState: first.state, now: fixedNow(LATER_NOW) })
      expect(second.state.conflicts).toEqual([])
      expect(second.state.cursor.files['inbox/stable.md']?.sha256).toBe(
        first.state.cursor.files['inbox/stable.md']?.sha256
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
