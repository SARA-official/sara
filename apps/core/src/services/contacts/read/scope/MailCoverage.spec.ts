import { beforeEach, describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import {
  MAIL_SYNC_FRESH_MS,
  accountMailCoverage,
  clearMailCoverageMemo,
  combineMailCoverage,
  contractMailQuality,
  mailCoverageWire,
  resolveMailCoverage,
  windowCoversDays,
  type MailAccountCoverage,
} from './MailCoverage'

const tenantId = '00000000-0000-4000-8000-000000000001'
const principalId = '00000000-0000-4000-8000-000000000002'
const first = '00000000-0000-4000-8000-00000000000a'
const second = '00000000-0000-4000-8000-00000000000b'
const now = new Date('2026-09-20T12:00:00.000Z')
const hours = (count: number) => new Date(now.getTime() - count * 3_600_000)

function row(id: string, overrides: Partial<Record<string, Date | null>> = {}) {
  return {
    id,
    provider: 'google',
    last_full_sync_at: null,
    last_delta_sync_at: null,
    ...overrides,
  } as {
    id: string
    provider: string
    last_full_sync_at: Date | null
    last_delta_sync_at: Date | null
  }
}

function complete(id: string, since: string): MailAccountCoverage {
  return { accountId: id, provider: 'google', quality: 'complete_since', since, lastSyncAt: null }
}

function recordingDb(earliest: unknown[]) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: query.sql.includes('as earliest') ? earliest : [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  return {
    statements,
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
  }
}

beforeEach(() => clearMailCoverageMemo())

describe('one mailbox states a window, not a flag (decision D2)', () => {
  it('is complete from its earliest stored message while it keeps syncing', () => {
    const coverage = accountMailCoverage(
      row(first, { last_delta_sync_at: hours(2) }),
      new Date('2024-04-21T07:45:14.000Z'),
      now
    )
    expect(coverage).toMatchObject({
      quality: 'complete_since',
      since: '2024-04-21T07:45:14.000Z',
      lastSyncAt: hours(2).toISOString(),
    })
  })

  it('counts a full sync as at least as good as a delta sync', () => {
    const coverage = accountMailCoverage(
      row(first, { last_full_sync_at: hours(1), last_delta_sync_at: hours(40) }),
      new Date('2025-01-01T00:00:00.000Z'),
      now
    )
    expect(coverage.quality).toBe('complete_since')
    expect(coverage.lastSyncAt).toBe(hours(1).toISOString())
  })

  it('falls back to partial one minute past the freshness limit', () => {
    const stale = new Date(now.getTime() - MAIL_SYNC_FRESH_MS - 60_000)
    const coverage = accountMailCoverage(
      row(first, { last_delta_sync_at: stale }),
      new Date('2024-01-01T00:00:00.000Z'),
      now
    )
    expect(coverage.quality).toBe('partial')
    // A partial mailbox proves no window at all, so it states none.
    expect(coverage.since).toBeNull()
  })

  it('knows nothing about a mailbox that never synced or holds no message', () => {
    expect(accountMailCoverage(row(first), null, now).quality).toBe('unknown')
    expect(
      accountMailCoverage(row(first, { last_delta_sync_at: hours(1) }), null, now).quality
    ).toBe('unknown')
  })
})

describe('several mailboxes intersect their windows', () => {
  it('takes the latest start, because only there does the statement hold for all of them', () => {
    const coverage = combineMailCoverage([
      complete(first, '2024-04-21T00:00:00.000Z'),
      complete(second, '2024-06-07T00:00:00.000Z'),
    ])
    expect(coverage.quality).toBe('complete_since')
    expect(coverage.since).toBe('2024-06-07T00:00:00.000Z')
    expect(coverage.reasonCode).toBeNull()
  })

  it('is partial with no window as soon as one mailbox is behind', () => {
    const coverage = combineMailCoverage([
      complete(first, '2024-04-21T00:00:00.000Z'),
      { accountId: second, provider: 'imap', quality: 'partial', since: null, lastSyncAt: null },
    ])
    expect(coverage).toMatchObject({
      quality: 'partial',
      since: null,
      reasonCode: 'mail_sync_stale',
    })
  })

  it('is unknown, never zero, when no mailbox contributes anything', () => {
    expect(combineMailCoverage([])).toMatchObject({
      quality: 'unknown',
      since: null,
      reasonCode: 'no_mail_account',
    })
    expect(
      combineMailCoverage([
        { accountId: first, provider: 'google', quality: 'unknown', since: null, lastSyncAt: null },
      ])
    ).toMatchObject({ quality: 'unknown', reasonCode: 'mail_never_synced' })
  })

  it('keeps a window that only one of two mailboxes proves as partial, not complete', () => {
    const coverage = combineMailCoverage([
      complete(first, '2024-04-21T00:00:00.000Z'),
      {
        accountId: second,
        provider: 'imap',
        quality: 'unknown',
        since: null,
        lastSyncAt: hours(1).toISOString(),
      },
    ])
    expect(coverage.quality).toBe('partial')
    expect(coverage.reasonCode).toBe('mail_no_synced_messages')
  })
})

describe('the window decides what may be said about an absence', () => {
  it('cannot judge "quiet for 90 days" from a window of ten', () => {
    const short = combineMailCoverage([complete(first, hours(24 * 10).toISOString())])
    expect(windowCoversDays(short, 90, now)).toBe(false)
    const long = combineMailCoverage([complete(first, '2024-01-01T00:00:00.000Z')])
    expect(windowCoversDays(long, 90, now)).toBe(true)
  })

  it('never lets a partial or unknown window judge an absence', () => {
    expect(windowCoversDays(combineMailCoverage([]), 1, now)).toBe(false)
  })
})

describe('resolving the window against the database', () => {
  it('reads the earliest message only for mailboxes that are still syncing', async () => {
    const { db, statements } = recordingDb([
      { source_account_id: first, earliest: new Date('2024-04-21T00:00:00.000Z') },
    ])
    const coverage = await resolveMailCoverage(db, {
      tenantId,
      principalId,
      accounts: [
        row(first, { last_delta_sync_at: hours(1) }),
        row(second, { last_delta_sync_at: hours(50) }),
      ],
      now,
    })
    const aggregate = statements.find((query) => query.sql.includes('as earliest'))!
    expect(aggregate.parameters).toContain(first)
    expect(aggregate.parameters).not.toContain(second)
    expect(coverage.quality).toBe('partial')
  })

  it('runs no statement at all when every mailbox is behind', async () => {
    const { db, statements } = recordingDb([])
    const coverage = await resolveMailCoverage(db, {
      tenantId,
      principalId,
      accounts: [row(first, { last_delta_sync_at: hours(50) })],
      now,
    })
    expect(statements).toHaveLength(0)
    expect(coverage.quality).toBe('partial')
  })

  it('answers a second read of the same mailbox state from the memo', async () => {
    const { db, statements } = recordingDb([
      { source_account_id: first, earliest: new Date('2024-04-21T00:00:00.000Z') },
    ])
    const input = {
      tenantId,
      principalId,
      accounts: [row(first, { last_delta_sync_at: hours(1) })],
      now,
    }
    await resolveMailCoverage(db, input)
    await resolveMailCoverage(db, input)
    expect(statements.filter((query) => query.sql.includes('as earliest'))).toHaveLength(1)
  })
})

describe('the three-state form every contacts read contract knows', () => {
  it('reports a window as complete and carries it on the wire', () => {
    const coverage = combineMailCoverage([complete(first, '2024-04-21T00:00:00.000Z')])
    expect(contractMailQuality(coverage)).toBe('complete')
    expect(mailCoverageWire(coverage)).toEqual({
      quality: 'complete_since',
      since: '2024-04-21T00:00:00.000Z',
      reason_code: null,
      accounts: [
        {
          account_id: first,
          provider: 'google',
          quality: 'complete_since',
          since: '2024-04-21T00:00:00.000Z',
          last_sync_at: null,
        },
      ],
    })
  })
})
