// Who has this address? The same contacts as before, but the database leaves out the others.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadContactBySelector } from '../../../ai-employees/canonical/tools/executor/shared'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { ContactService } from '../../ContactService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { contactMayHaveAddress } from './contactAddress'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111', user = randomUUID()
const stored: Record<string, unknown> = {
  main: { email: 'ada@example.com' },
  'main in capitals': { email: ' ADA@Example.COM ' },
  'second address': { email: 'other@example.com', emails: [{ label: 'Büro', value: 'Ada@example.com' }] },
  'text in the list': { emails: ['ada@example.com'] },
  'old form': { emails: [{ address: 'ada@example.com' }] },
  // The text is there, the address is not his.
  'longer address': { email: 'xada@example.com' },
  'only a label': { email: 'x@example.com', emails: [{ label: 'ada@example.com', value: 'y@example.com' }] },
  underscore: { email: 'a_a@example.com' },
  none: {}, nothing: null,
}
const names = (contacts: readonly { last_name: string | null }[]) => contacts.map(contact => contact.last_name).sort()
const run = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: user, tenantRole: 'user', isPlatformAdmin: false } as never, work)

describe.skipIf(!url)('contacts by address', () => {
  beforeAll(async () => {
    for (const [name, contacts] of Object.entries(stored)) await sql`INSERT INTO contact(id,tenant_id,first_name,last_name,contacts)
      VALUES (${randomUUID()}::uuid,${tenantId}::uuid,'Address',${name},${contacts === null ? null : JSON.stringify(contacts)}::jsonb)`.execute(admin!)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })
  const find = (...emails: string[]) => run(async () => names(await new ContactService().findByEmails(tenantId, emails) as never))

  it('finds the main and every further address in any letter case, and nobody else', async () => {
    const ada = ['main', 'main in capitals', 'old form', 'second address', 'text in the list']
    expect(await find('ada@example.com')).toEqual(ada)
    expect(await find(' ADA@EXAMPLE.com ')).toEqual(ada)
    expect(await find('ada@example.com', 'xada@example.com')).toEqual([...ada, 'longer address'].sort())
    // A sign that means "any character" in the database is only itself here.
    expect(await find('a_a@example.com')).toEqual(['underscore'])
    expect(await find('nobody@example.com')).toEqual([])
    // The others are not even loaded.
    const loaded = await run(() => getDatabase().selectFrom('contact').select('last_name').where('tenant_id', '=', tenantId).where('first_name', '=', 'Address')
      .where(contactMayHaveAddress('contact', ['nobody@example.com'])).execute())
    expect(loaded).toEqual([])
  })

  it('opens the one contact by a further address, too', async () => {
    const found = await run(() => loadContactBySelector(getDatabase(), tenantId, { selector_type: 'email_address', email_address: 'y@example.com' }))
    expect(found.ok && found.value.last_name).toBe('only a label')
  })
})
