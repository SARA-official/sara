import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { clearMailCoverageMemo } from './MailCoverage'
import { MAIL_SOURCE_PROVIDERS, resolveAuthorizedContactScope } from './AuthorizedContactScope'

const tenantId = '00000000-0000-4000-8000-000000000001'
const principalId = '00000000-0000-4000-8000-000000000002'
const contactId = '00000000-0000-4000-8000-000000000003'
const accountId = '00000000-0000-4000-8000-000000000004'
const secondAccountId = '00000000-0000-4000-8000-000000000005'
const request = { tenantId, user: { id: principalId } } as unknown as FastifyRequest
const now = new Date('2026-09-19T10:00:00.000Z')
const hours = (count: number) => new Date(now.getTime() - count * 3_600_000)

/** Answers the contact read, the mailbox read and the earliest-message read; records statements. */
function fakeDb(accounts: unknown[], earliest: unknown[] = []) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('from "contact"'))
          return {
            rows: [{ id: contactId, contacts: { email: 'ada@example.test' }, updated_at: now }],
          }
        if (query.sql.includes('from "integration_account"')) return { rows: accounts }
        if (query.sql.includes('as earliest')) return { rows: earliest }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

function account(overrides: Record<string, unknown>) {
  return {
    id: accountId,
    provider: 'google',
    updated_at: now,
    last_full_sync_at: null,
    last_delta_sync_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  clearMailCoverageMemo()
  vi.useFakeTimers()
  vi.setSystemTime(now)
})

afterEach(() => {
  vi.useRealTimers()
  clearMailCoverageMemo()
})

describe('D-2 the contact scope counts only mailboxes as mail sources', () => {
  it('reads mail sources from mailbox providers only, never the internal SARA calendar account', async () => {
    // The user whose only account is "SARA Internal": the database returns no mailbox.
    const { db, statements } = fakeDb([])
    const scope = await resolveAuthorizedContactScope(db, request, contactId)
    const accounts = statements.find((query) => query.sql.includes('from "integration_account"'))!
    expect(accounts.parameters).toEqual(expect.arrayContaining([...MAIL_SOURCE_PROVIDERS]))
    expect(accounts.parameters).not.toContain('sara')
    // No mailbox: nothing is known, so no reader may state an exact 0.
    expect(scope.accountIds).toEqual([])
    expect(scope.sourceCoverage).toBe('unknown')
    expect(scope.sourceKnown).toBe(false)
    expect(scope.mailCoverage).toMatchObject({
      quality: 'unknown',
      since: null,
      reasonCode: 'no_mail_account',
    })
  })
})

describe('D2 the mail window replaces the full-sync flag', () => {
  it('is complete from the earliest stored message while the mailbox keeps syncing', async () => {
    const { db } = fakeDb(
      [account({ last_delta_sync_at: hours(2) })],
      [{ source_account_id: accountId, earliest: new Date('2024-04-21T07:45:14.000Z') }]
    )
    const scope = await resolveAuthorizedContactScope(db, request, contactId)
    // `last_full_sync_at` is never written; before D2 this same mailbox read as "partial".
    expect(scope.sourceCoverage).toBe('complete')
    expect(scope.mailCoverage).toMatchObject({
      quality: 'complete_since',
      since: '2024-04-21T07:45:14.000Z',
      reasonCode: null,
    })
  })

  it('falls back to partial when the mailbox has not synced for more than a day', async () => {
    const { db, statements } = fakeDb(
      [account({ last_delta_sync_at: hours(30) })],
      [{ source_account_id: accountId, earliest: new Date('2024-04-21T07:45:14.000Z') }]
    )
    const scope = await resolveAuthorizedContactScope(db, request, contactId)
    expect(scope.sourceCoverage).toBe('partial')
    expect(scope.mailCoverage).toMatchObject({
      quality: 'partial',
      since: null,
      reasonCode: 'mail_sync_stale',
    })
    // A stale mailbox is partial whatever its history is, so the aggregate never runs.
    expect(statements.some((query) => query.sql.includes('as earliest'))).toBe(false)
  })

  it('takes the latest of two windows, so the statement holds for both mailboxes', async () => {
    const { db } = fakeDb(
      [
        account({ last_delta_sync_at: hours(1) }),
        account({ id: secondAccountId, provider: 'microsoft', last_delta_sync_at: hours(3) }),
      ],
      [
        { source_account_id: accountId, earliest: new Date('2024-04-21T00:00:00.000Z') },
        { source_account_id: secondAccountId, earliest: new Date('2024-06-07T00:00:00.000Z') },
      ]
    )
    const scope = await resolveAuthorizedContactScope(db, request, contactId)
    expect(scope.mailCoverage.quality).toBe('complete_since')
    expect(scope.mailCoverage.since).toBe('2024-06-07T00:00:00.000Z')
    expect(scope.mailCoverage.accounts).toHaveLength(2)
  })

  it('is partial as soon as one of two mailboxes is behind', async () => {
    const { db } = fakeDb(
      [
        account({ last_delta_sync_at: hours(1) }),
        account({ id: secondAccountId, provider: 'microsoft', last_delta_sync_at: hours(48) }),
      ],
      [{ source_account_id: accountId, earliest: new Date('2024-04-21T00:00:00.000Z') }]
    )
    const scope = await resolveAuthorizedContactScope(db, request, contactId)
    expect(scope.sourceCoverage).toBe('partial')
    expect(scope.mailCoverage.since).toBeNull()
    expect(scope.mailCoverage.reasonCode).toBe('mail_sync_stale')
  })

  it('states no window for a mailbox that never synced, and none for one that holds no mail', async () => {
    const neverSynced = await resolveAuthorizedContactScope(
      fakeDb([account({})]).db,
      request,
      contactId
    )
    expect(neverSynced.sourceCoverage).toBe('unknown')
    expect(neverSynced.mailCoverage.reasonCode).toBe('mail_never_synced')
    clearMailCoverageMemo()
    // Syncing, but nothing stored: how far back the sync reached cannot be read off an empty
    // mailbox, and "complete since now" would turn "nothing known" into an exact zero.
    const empty = await resolveAuthorizedContactScope(
      fakeDb([account({ last_delta_sync_at: hours(1) })], []).db,
      request,
      contactId
    )
    expect(empty.sourceCoverage).toBe('unknown')
    expect(empty.mailCoverage.reasonCode).toBe('mail_no_synced_messages')
  })
})
