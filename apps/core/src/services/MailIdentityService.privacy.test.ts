import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({
  // Imported services may capture the database handle during construction. Refuse every
  // operation on it; the inventory itself receives the explicit in-memory fixture below.
  getDatabase: () => new Proxy({}, { get() { throw new Error('no database in this unit test') } }),
}))

vi.mock('../config/database-query-access', () => ({
  executeReadOnlyDatabaseQuery: async (_db: unknown, compiled: { execute: () => Promise<unknown[]> }) => ({ rows: await compiled.execute() }),
}))

import { renderCanonicalAgentChatPrompt } from '../ai-employees/canonical/sources/chat/prompt'
import { loadMailSourceIdentities } from './MailIdentityService'

const TENANT = '00000000-0000-4000-8000-0000000000aa'
const OTHER_TENANT = '00000000-0000-4000-8000-0000000000bb'
const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, unknown>

const ACCOUNTS: Row[] = [
  account('a-work', TENANT, USER_A, 'a.work@company-a.example', { is_primary: true }),
  account('a-paused', TENANT, USER_A, 'a.old@company-a.example', { status: 'paused' }),
  account('a-trashed', TENANT, USER_A, 'a.trashed@company-a.example', {
    deleted_at: new Date('2026-10-01T00:00:00Z'),
  }),
  account('b-private', TENANT, USER_B, 'b.private@family-b.example', { is_primary: true }),
  account('a-other-tenant', OTHER_TENANT, USER_A, 'a.elsewhere@other.example'),
  account('a-telegram', TENANT, USER_A, null, { provider: 'telegram' }),
]

function account(
  id: string,
  tenantId: string,
  userId: string,
  email: string | null,
  extra: Row = {}
): Row {
  return {
    id,
    tenant_id: tenantId,
    user_id: userId,
    provider: 'google',
    account_email: email,
    account_label: `label of ${id}`,
    status: 'active',
    is_primary: false,
    updated_at: new Date('2026-10-08T00:00:00Z'),
    deleted_at: null,
    ...extra,
  }
}

/** The few query-builder calls the loader makes, applied to in-memory rows. */
function fakeDb(rows: Row[]) {
  const filters: Array<(row: Row) => boolean> = []
  let rawPredicates = 0
  const builder = {
    compile: () => ({ execute: builder.execute }),
    select: () => builder,
    orderBy: () => builder,
    where(column: unknown, operator?: string, value?: unknown) {
      if (typeof column !== 'string') {
        // The one raw predicate the loader issues: `deleted_at IS NULL`.
        rawPredicates += 1
        filters.push((row) => row.deleted_at === null)
        return builder
      }
      filters.push((row) => {
        const actual = row[column]
        if (operator === '=') return actual === value
        if (operator === 'in') return (value as unknown[]).includes(actual)
        if (operator === 'is') return actual === value
        if (operator === 'is not') return actual !== value
        throw new Error(`unexpected operator ${operator}`)
      })
      return builder
    },
    execute: async () => {
      expect(rawPredicates).toBe(1)
      return rows.filter((row) => filters.every((filter) => filter(row)))
    },
  }
  return {
    selectFrom(table: string) {
      expect(table).toBe('integration_account')
      return builder
    },
  } as any
}

async function promptFor(userId: string | null) {
  const identities = await loadMailSourceIdentities(TENANT, userId, fakeDb(ACCOUNTS))
  return renderCanonicalAgentChatPrompt({
    requestedByUserId: userId,
    toolDefinitions: [],
    context: {
      agent: { name: 'SARA' },
      transcript_messages: [],
      loadedAt: new Date('2026-10-08T12:00:00.000Z'),
      mail_source_identities: identities,
    } as any,
  })
}

describe('mailbox identities in a chat prompt', () => {
  it("never puts another member's mailbox into a user's prompt", async () => {
    const promptA = await promptFor(USER_A)
    expect(promptA).toContain('a.work@company-a.example')
    expect(promptA).not.toContain('b.private@family-b.example')
    expect(promptA).not.toContain('label of b-private')
    expect(promptA).not.toContain('source_account_id="b-private"')

    const promptB = await promptFor(USER_B)
    expect(promptB).toContain('b.private@family-b.example')
    expect(promptB).not.toContain('company-a.example')
  })

  it('lists the own imported archive, and not the one of another member', async () => {
    const archives = [account('a-archive', TENANT, USER_A, 'a.old@company-a.example', { provider: 'mail_import' }),
      account('b-archive', TENANT, USER_B, 'b.old@family-b.example', { provider: 'mail_import' })]
    const identities = await loadMailSourceIdentities(TENANT, USER_A, fakeDb(archives))
    expect(identities.map(({ source_account_id, provider }) => [source_account_id, provider])).toEqual([['a-archive', 'mail_import']])
  })

  it('lists the own paused mailbox with its status, and no trashed or foreign-tenant one', async () => {
    const identities = await loadMailSourceIdentities(TENANT, USER_A, fakeDb(ACCOUNTS))
    expect(identities.map((identity) => identity.source_account_id).sort()).toEqual([
      'a-paused',
      'a-work',
    ])
    expect(identities.find((identity) => identity.source_account_id === 'a-paused')?.status).toBe(
      'paused'
    )
  })

  it('accepts the owner id in any letter case', async () => {
    const identities = await loadMailSourceIdentities(
      TENANT,
      USER_A.toUpperCase(),
      fakeDb(ACCOUNTS.map((row) => ({ ...row })))
    )
    expect(identities).toHaveLength(2)
  })

  it('returns no mailbox at all without a usable requesting user', async () => {
    for (const owner of [null, undefined, '', 'not-a-uuid', `${USER_A}' OR '1'='1`]) {
      expect(await loadMailSourceIdentities(TENANT, owner, fakeDb(ACCOUNTS))).toEqual([])
    }
    const prompt = await promptFor(null)
    expect(prompt).toContain('<no_connected_mailboxes />')
    expect(prompt).not.toContain('company-a.example')
    expect(prompt).not.toContain('family-b.example')
  })
})


it('includes the rejected-grant reason for Chat/B without exposing credential or other-owner metadata', async () => {
  const rows = ACCOUNTS.map(row => ({ ...row, ...(row.id === 'a-work' ? {
    status: 'error', last_heartbeat_error: { code: 'OAUTH_RECONNECT_REQUIRED', secret: 'TEST-never-visible' },
  } : {}) }))
  const identities = await loadMailSourceIdentities(TENANT, USER_A, fakeDb(rows))
  const prompt = renderCanonicalAgentChatPrompt({ requestedByUserId: USER_A, toolDefinitions: [], context: {
    agent: { name: 'SARA' }, transcript_messages: [], loadedAt: new Date(), mail_source_identities: identities,
  } as any })
  expect(prompt).toContain('Posteingang nicht verfügbar: Konto neu verbinden')
  expect(prompt).not.toContain('TEST-never-visible')
  expect(prompt).not.toContain('b.private@family-b.example')
})
