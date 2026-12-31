import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { expect, it, vi } from 'vitest'
vi.mock('../config/database', () => ({ getDatabase: () => { throw Error('No live database') } }))
import { resolveMailboxReadScope, mailboxReadScopeLimitations, mailboxOwnerScopeLimitations } from './MailIdentityService'
const USER = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const BROKEN = '33333333-3333-4333-8333-333333333333'
const HEALTHY = '44444444-4444-4444-8444-444444444444'
it.each([false, true])('reads the stored mail of a mailbox that needs a reconnect and says so; healthy sibling=%s', async healthy => {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: [{ id: BROKEN, reconnect_required: true }, ...(healthy ? [{ id: HEALTHY, reconnect_required: false }] : [])] }
  }, streamQuery: async function* () { throw Error('unused') } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const scope = await resolveMailboxReadScope(db, { tenantId: TENANT, userId: USER })
    expect(scope.readable).toBe(true)
    expect(scope.sourceAccountIds).toEqual(healthy ? [BROKEN, HEALTHY] : [BROKEN])
    expect(mailboxReadScopeLimitations(scope)).toContain('Posteingang nicht verfügbar: Konto neu verbinden')
    const selected = await resolveMailboxReadScope(db, { tenantId: TENANT, userId: USER, requestedSourceAccountIds: [HEALTHY] })
    expect(mailboxReadScopeLimitations(selected)).not.toContain('Posteingang nicht verfügbar: Konto neu verbinden')
    expect(queries[0]?.parameters).toContain(TENANT)
    expect(queries[0]?.parameters).toContain(USER)
    expect(queries[0]?.sql).toContain('ia.user_id =')
  } finally { await db.destroy() }
})


it('formats measured mailbox scope in German without changing read-grant semantics', () => {
  const scope = { tenantId: TENANT, userId: USER, outcome: 'scoped' as const, readable: true,
    ownedSourceAccountIds: [BROKEN, HEALTHY], sourceAccountIds: [HEALTHY], droppedSourceAccountIds: ['foreign'] }
  expect(mailboxOwnerScopeLimitations(scope)).toEqual([
    'Der Suchumfang umfasst 1 von 2 verfügbaren Postfächern (eigene Postfächer); alle anderen Postfächer sind außerhalb dieser Suche.',
    '1 angefragtes Postfach ist nicht lesbar und wurde nicht durchsucht.',
  ])
  expect(mailboxReadScopeLimitations(scope)[0]).toContain('eigene oder ausdrücklich zum Lesen freigegebene')
  const capped = { ...scope, droppedSourceAccountIds: Array.from({ length: 20 }, (_, index) => `foreign-${index}`) }
  expect(mailboxReadScopeLimitations(capped)[1]).toContain('mindestens 20')
  expect(mailboxOwnerScopeLimitations({ ...scope, outcome: 'no_active_mailbox', readable: false,
    ownedSourceAccountIds: [], sourceAccountIds: [] })[0]).toContain('0 Mails gelesen')
  expect(mailboxOwnerScopeLimitations({ ...scope, outcome: 'requested_mailboxes_not_owned', readable: false,
    sourceAccountIds: [] })[0]).toContain('0 von 2 verfügbaren Postfächern')
})
