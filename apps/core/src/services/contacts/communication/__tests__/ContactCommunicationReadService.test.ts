import { describe, expect, it } from 'vitest'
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
  ContactScopeError,
  resolveAuthorizedCompanyContactScope,
  resolveAuthorizedContactScope,
} from '../../read/scope/AuthorizedContactScope'
import {
  CommunicationQueryError,
  communicationQueryFingerprint,
  decodeCommunicationCursor,
  encodeCommunicationCursor,
  normalizeCommunicationQuery,
  scopedMessagePredicate,
} from '../../read/query/communicationQuery'
import { mapCommunicationResponse } from '../mapCommunicationResponse'
import type { ContactCommunicationResult } from '../ContactCommunicationReadService'
import { ContactCommunicationReadService } from '../ContactCommunicationReadService'
import { testFastifyRequest } from '../../read/test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000011'
const bob = '00000000-0000-4000-8000-000000000012'
const contactId = '00000000-0000-4000-8000-000000000101'
const companyId = '00000000-0000-4000-8000-000000000102'
const accountA = '00000000-0000-4000-8000-000000000201'
const accountB = '00000000-0000-4000-8000-000000000202'
const addressId = '00000000-0000-4000-8000-000000000301'
const now = new Date('2030-01-01T00:00:00.000Z')
const secret = Buffer.alloc(32, 7)

const fixtures = {
  contact: [
    {
      id: contactId,
      tenant_id: tenant,
      contacts: {
        email: 'shared@invalid.test',
        emails: ['other@invalid.test'],
      },
      updated_at: now,
    },
  ],
  integration_account: [
    {
      id: accountA,
      tenant_id: tenant,
      user_id: alice,
      status: 'active',
      provider: 'imap',
      updated_at: now,
      last_full_sync_at: now,
      last_delta_sync_at: now,
    },
    {
      id: accountB,
      tenant_id: tenant,
      user_id: bob,
      status: 'active',
      provider: 'imap',
      updated_at: now,
      last_full_sync_at: now,
      last_delta_sync_at: now,
    },
  ],
  contact_point: [
    { id: addressId, tenant_id: tenant, type: 'email', value_norm: 'shared@invalid.test' },
  ],
  contact_channel_link: [] as Array<Record<string, unknown>>,
  company: [{ id: companyId, tenant_id: tenant, updated_at: now }],
  contact_company: [
    {
      id: contactId,
      tenant_id: tenant,
      company_id: companyId,
      is_current: true,
      contacts: {
        email: 'shared@invalid.test',
        emails: ['other@invalid.test'],
      },
      updated_at: now,
    },
  ],
}

/**
 * The scope read also asks, in raw SQL, for the earliest stored message per mailbox (the mail
 * window of decision D2). The double answers that one statement from `earliest`.
 */
function fakeDatabase(
  overrides: Record<string, unknown> = {},
  earliest: Array<{ source_account_id: string; earliest: Date | null }> = [
    { source_account_id: accountA, earliest: new Date('2029-01-01T00:00:00.000Z') },
    { source_account_id: accountB, earliest: new Date('2029-01-01T00:00:00.000Z') },
  ]
): Kysely<Database> {
  const data = { ...fixtures, ...overrides } as unknown as Record<
    keyof typeof fixtures,
    Record<string, unknown>[]
  >
  const rawExecutor: Record<string, unknown> = {
    transformQuery: (node: unknown) => node,
    compileQuery: () => ({ sql: 'raw', parameters: [] }),
    executeQuery: async () => ({ rows: earliest }),
  }
  rawExecutor.withPlugins = () => rawExecutor
  return {
    getExecutor: () => rawExecutor,
    selectFrom(table: keyof typeof fixtures) {
      const tableName = table.split(' ')[0] as keyof typeof fixtures
      const predicates: Array<(row: Record<string, unknown>) => boolean> = []
      const builder = {
        select() {
          return builder
        },
        innerJoin() {
          return builder
        },
        where(column: string, operator: string, value: unknown) {
          const key = column.split('.').at(-1) ?? column
          predicates.push((row) =>
            operator === 'in'
              ? (value as string[]).includes(row[key] as string)
              : operator === 'is'
                ? row[key] == value
                : row[key] === value
          )
          return builder
        },
        async execute() {
          return data[tableName].filter((row) => predicates.every((test) => test(row)))
        },
        async executeTakeFirst() {
          return (await builder.execute())[0]
        },
      }
      return builder
    },
  } as unknown as Kysely<Database>
}

function recordingDatabase(messageRows: Array<Record<string, unknown>>) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('from "company"'))
          return { rows: [{ id: companyId, updated_at: now }] }
        if (query.sql.includes('from "contact_company"')) return { rows: fixtures.contact }
        if (query.sql.includes('from "contact"')) return { rows: fixtures.contact }
        if (query.sql.includes('from "integration_account"'))
          return { rows: [fixtures.integration_account[0]] }
        if (query.sql.includes('as source_count'))
          return {
            rows: [
              {
                total: String(messageRows.length),
                source_count: String(messageRows.length),
                revision_updated_at: messageRows.length ? now : null,
              },
            ],
          }
        if (query.sql.includes('from records') && query.sql.includes('order by occurred_at desc')) {
          return { rows: messageRows }
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    statements,
  }
}

describe('authorized communication scope', () => {
  it('keeps company scope on the active tenant, current linked people, and the principal mailbox', async () => {
    const aliceScope = await resolveAuthorizedCompanyContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      companyId
    )
    const bobScope = await resolveAuthorizedCompanyContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, bob),
      companyId
    )
    expect(aliceScope.contactIds).toEqual([contactId])
    expect(aliceScope.accountIds).toEqual([accountA])
    expect(bobScope.accountIds).toEqual([accountB])
    expect(aliceScope.fingerprint).not.toBe(bobScope.fingerprint)
    await expect(
      resolveAuthorizedCompanyContactScope(
        fakeDatabase(),
        testFastifyRequest(tenant, alice),
        companyId,
        { accountIds: [accountB] }
      )
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      resolveAuthorizedCompanyContactScope(
        fakeDatabase(),
        testFastifyRequest('00000000-0000-4000-8000-000000000099', alice),
        companyId
      )
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('derives separate mailbox scopes for two users in one tenant and rejects another mailbox', async () => {
    const db = fakeDatabase()
    const first = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, alice),
      contactId
    )
    const second = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, bob),
      contactId
    )
    expect(first.accountIds).toEqual([accountA])
    expect(second.accountIds).toEqual([accountB])
    expect(first.fingerprint).not.toBe(second.fingerprint)
    await expect(
      resolveAuthorizedContactScope(db, testFastifyRequest(tenant, alice), contactId, {
        accountIds: [accountB],
      })
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('distinguishes an unknown source from an authorized complete empty message set', async () => {
    const complete = await resolveAuthorizedContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      contactId
    )
    expect(complete.sourceCoverage).toBe('complete')
    expect(complete.sourceKnown).toBe(true) // A zero-row query in this scope can report exact zero.
    const absent = await resolveAuthorizedContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      contactId,
      {
        accountIds: [],
      }
    )
    expect(absent.sourceCoverage).toBe('unknown')
    expect(absent.sourceKnown).toBe(false)
    const unsynced = await resolveAuthorizedContactScope(
      fakeDatabase({
        integration_account: fixtures.integration_account.map((account) => ({
          ...account,
          last_full_sync_at: null,
          last_delta_sync_at: null,
        })),
      }),
      testFastifyRequest(tenant, alice),
      contactId
    )
    expect(unsynced.sourceCoverage).toBe('unknown')
  })

  it('applies account and address selections without widening an empty selection', async () => {
    const scoped = await resolveAuthorizedContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      contactId,
      {
        accountIds: [accountA],
        addressIds: [addressId],
      }
    )
    expect(scoped.addresses).toEqual(['shared@invalid.test'])
    const empty = await resolveAuthorizedContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      contactId,
      {
        addressIds: [],
      }
    )
    expect(empty.sourceKnown).toBe(false)
    await expect(
      resolveAuthorizedContactScope(fakeDatabase(), testFastifyRequest(tenant, alice), contactId, {
        addressIds: [accountB],
      })
    ).rejects.toBeInstanceOf(ContactScopeError)
  })

  it('includes canonical email links the legacy record does not carry, current or ended', async () => {
    const canonicalId = '00000000-0000-4000-8000-000000000302'
    const db = fakeDatabase({
      contact_point: [
        ...fixtures.contact_point,
        { id: canonicalId, tenant_id: tenant, type: 'email', value_norm: 'added@invalid.test' },
      ],
      contact_channel_link: [
        { tenant_id: tenant, person_id: contactId, contact_point_id: canonicalId, type: 'email' },
      ],
    })
    const all = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, alice),
      contactId
    )
    expect(all.addresses).toEqual([
      'added@invalid.test',
      'other@invalid.test',
      'shared@invalid.test',
    ])
    const selected = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, alice),
      contactId,
      { addressIds: [canonicalId] }
    )
    expect(selected.addresses).toEqual(['added@invalid.test'])
    // Without the link, the same registered address is not this contact's and is refused.
    const unlinked = fakeDatabase({
      contact_point: [
        ...fixtures.contact_point,
        { id: canonicalId, tenant_id: tenant, type: 'email', value_norm: 'added@invalid.test' },
      ],
    })
    await expect(
      resolveAuthorizedContactScope(unlinked, testFastifyRequest(tenant, alice), contactId, {
        addressIds: [canonicalId],
      })
    ).rejects.toMatchObject({ code: 'invalid_selection' })
  })
})

describe('communication query binding', () => {
  it('deduplicates company messages before both count and page under the same mailbox scope', async () => {
    const { db, statements } = recordingDatabase([])
    const result = await new ContactCommunicationReadService(db, secret).readCompanyMessages(
      testFastifyRequest(tenant, alice),
      companyId,
      { limit: 25 }
    )
    expect(result.data?.count).toEqual({ value: 0, relation: 'exact' })
    const wire = mapCommunicationResponse(result, 'company-message-request', now.toISOString())
    expect(wire.scope).toMatchObject({
      tenant_id: tenant,
      principal_id: alice,
      applied_filters: { company_id: companyId },
    })
    expect(wire.data?.items).toEqual([])
    const reads = statements.filter((statement) => statement.sql.includes('raw_message as'))
    expect(reads).toHaveLength(2)
    for (const statement of reads) {
      expect(statement.sql).toContain('distinct on (message_key)')
      expect(statement.sql).toContain('em.tenant_id')
      expect(statement.sql).toContain('em.user_id')
      expect(statement.sql).toContain('em.source_account_id')
      expect(statement.parameters).toContain(tenant)
      expect(statement.parameters).toContain(alice)
      expect(statement.parameters).toContain(accountA)
      expect(statement.parameters).not.toContain(accountB)
    }
  })

  it('uses the same authorized relation for count and page, including an exact empty set', async () => {
    const { db, statements } = recordingDatabase([])
    const result = await new ContactCommunicationReadService(db, secret).read(
      testFastifyRequest(tenant, alice),
      contactId,
      { section: 'messages', limit: 25 }
    )
    expect(result.data?.count).toEqual({ value: 0, relation: 'exact' })
    expect(result.data?.items).toEqual([])
    const reads = statements.filter((statement) => statement.sql.includes('with base as'))
    expect(reads).toHaveLength(2)
    for (const statement of reads) {
      expect(statement.sql).toContain('em.user_id')
      expect(statement.sql).toContain('em.source_account_id')
      expect(statement.sql).toContain('em.from_email_norm')
      expect(statement.parameters).toContain(alice)
      expect(statement.parameters).toContain(accountA)
      expect(statement.parameters).not.toContain(accountB)
    }
  })

  it('uses one account, address, user and half-open UTC predicate for message counts and rows', async () => {
    const scope = await resolveAuthorizedContactScope(
      fakeDatabase(),
      testFastifyRequest(tenant, alice),
      contactId,
      {
        accountIds: [accountA],
        addressIds: [addressId],
      }
    )
    const query = normalizeCommunicationQuery({
      section: 'messages',
      limit: 25,
      from: '2030-01-01T00:00:00Z',
      to: '2030-02-01T00:00:00Z',
    })
    const { db: compiler } = recordingDatabase([])
    const compiled = scopedMessagePredicate(scope, query).compile(compiler)
    expect(compiled.sql).toContain('em.tenant_id')
    expect(compiled.sql).toContain('em.user_id')
    expect(compiled.sql).toContain('em.source_account_id')
    expect(compiled.sql).toContain('em.from_email_norm')
    expect(compiled.sql).toContain('coalesce(em.sent_at, em.received_at) <')
    expect(compiled.parameters).toContain(alice)
    expect(compiled.parameters).toContain(accountA)
    expect(compiled.parameters).toContain('shared@invalid.test')
    expect(compiled.parameters).not.toContain(accountB)
  })

  it('binds cursor to principal, scope, date predicate, section, sort and dataset revision', async () => {
    const db = fakeDatabase()
    const scope = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, alice),
      contactId
    )
    const other = await resolveAuthorizedContactScope(
      db,
      testFastifyRequest(tenant, bob),
      contactId
    )
    const input = {
      section: 'messages',
      limit: 25,
      from: '2030-01-01T00:00:00+00:00',
      to: '2030-02-01T00:00:00Z',
    } as const
    const query = normalizeCommunicationQuery(input)
    const fingerprint = communicationQueryFingerprint(scope, query)
    const token = encodeCommunicationCursor(
      { fingerprint, revision: 'revision-a', at: '2030-01-02T00:00:00.000Z', id: contactId },
      secret,
      1_893_456_000_000
    )
    expect(
      decodeCommunicationCursor(
        token,
        { fingerprint, revision: 'revision-a' },
        secret,
        1_893_456_000_001
      )
    ).toEqual({ at: '2030-01-02T00:00:00.000Z', id: contactId })
    for (const changed of [
      communicationQueryFingerprint(other, query),
      communicationQueryFingerprint(
        scope,
        normalizeCommunicationQuery({ ...input, section: 'threads' })
      ),
      communicationQueryFingerprint(
        scope,
        normalizeCommunicationQuery({ ...input, to: '2030-03-01T00:00:00Z' })
      ),
    ]) {
      expect(() =>
        decodeCommunicationCursor(
          token,
          { fingerprint: changed, revision: 'revision-a' },
          secret,
          1_893_456_000_001
        )
      ).toThrow(CommunicationQueryError)
    }
    expect(() =>
      decodeCommunicationCursor(
        token,
        { fingerprint, revision: 'revision-b' },
        secret,
        1_893_456_000_001
      )
    ).toThrowError('stale_cursor')
  })

  it('enforces a half-open UTC window', () => {
    const input = {
      section: 'messages',
      limit: 25,
      from: '2030-01-01T01:00:00+01:00',
      to: '2030-01-02T00:00:00Z',
    } as const
    const query = normalizeCommunicationQuery(input)
    expect(query.from).toBe('2030-01-01T00:00:00.000Z')
    expect(query.to).toBe('2030-01-02T00:00:00.000Z')
    expect(() =>
      normalizeCommunicationQuery({
        ...input,
        from: input.to,
        to: input.from,
      })
    ).toThrow(CommunicationQueryError)
    expect(() =>
      normalizeCommunicationQuery({ section: 'messages', limit: 25, from: '2030-01-01' })
    ).toThrow(CommunicationQueryError)
  })
})

describe('W00 response mapping', () => {
  const empty: ContactCommunicationResult = {
    scope: {
      tenant_id: tenant,
      principal_id: alice,
      perspective: 'personal',
      account_ids: [accountA],
      permission_revision: 'revision-a',
      applied_filters: { section: 'messages', from: null, to: null },
      relevance_policy: 'address_participation',
      dedup_state: 'source_message_identity_only',
    },
    coverage: {
      quality: 'complete',
      reason_codes: [],
      sources: [{ source: 'email_message', quality: 'complete' }],
      mail: {
        quality: 'complete_since',
        since: '2026-01-01T00:00:00.000Z',
        reason_code: null,
        accounts: [],
      },
    },
    freshness: {
      state: 'current',
      source_watermark: now.toISOString(),
      generated_at: now.toISOString(),
    },
    data: {
      items: [],
      count: { value: 0, relation: 'exact' },
      page_info: {
        mode: 'cursor',
        page: null,
        page_size: 25,
        dataset_revision: 'dataset-a',
        has_more: false,
        next_cursor: null,
        full_view_href: null,
      },
    },
  }

  it('preserves exact zero only for a complete authorized empty scope', () => {
    const wire = mapCommunicationResponse(empty, 'request-a', now.toISOString())
    expect(wire.data?.count).toEqual({ value: 0, relation: 'exact' })
    expect(wire.data?.items).toEqual([])
    expect(wire.scope.account_ids).toEqual([accountA])
  })

  it('keeps an unknown source distinct from an exact empty collection', () => {
    const unknown: ContactCommunicationResult = {
      ...empty,
      coverage: {
        quality: 'unknown',
        reason_codes: ['source_unknown'],
        sources: [{ source: 'email_message', quality: 'unknown' }],
        mail: { quality: 'unknown', since: null, reason_code: 'no_mail_account', accounts: [] },
      },
      data: null,
    }
    const wire = mapCommunicationResponse(unknown, 'request-b', now.toISOString())
    expect(wire.data).toBeNull()
    expect(wire.coverage.quality).toBe('unknown')
  })
})
