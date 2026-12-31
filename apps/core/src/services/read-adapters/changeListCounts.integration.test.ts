// A list of changes against the table: what it shows, plus what it says it leaves out, is what changed.
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { cleanupTenant, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createDefaultReadAdapterRegistry, readWorkspaceDomain } from './ReadAdapterRegistry'

const fixtures = createTestDb(), db = getDatabase()
const tenantId = id(), userId = id(), hat = id()
const dateRange = { from: '2026-12-10T00:00:00Z', to: '2026-12-11T00:00:00Z' }
const inside = '2026-12-10T12:00:00Z', before = '2026-12-01T12:00:00Z'
type Counted = { stores: { tasks: { total_count: number; not_listed?: { proposals: number; new_proposals: number; development_commitments: number } } } }
const read = (readMode: 'changes' | 'changes_digest', cursor?: string) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, () =>
  readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, domain: 'current_state', readMode, stores: ['tasks'], answerContract: 'list', count: 5, dateRange, cursor } as never))
async function all(readMode: 'changes' | 'changes_digest') {
  const rows: Record<string, unknown>[] = []
  let page = await read(readMode)
  const first = page
  rows.push(...page.records)
  while (page.meta.continuation.token) { page = await read(readMode, page.meta.continuation.token); rows.push(...page.records) }
  return { rows, first, last: page }
}

describe('changed tasks in a list of changes', () => {
  beforeAll(async () => {
    await ensureTenant(fixtures, tenantId)
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`.execute(fixtures)
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      await sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Zahlen')`.execute(trx)
      // Order numbers and change times come from triggers. This test sets both by hand.
      await sql`SET LOCAL session_replication_role=replica`.execute(trx)
      let order = 0
      const task = async (title: string, created: string, kind: 'plain' | 'proposal' | 'dev', updated = inside) => {
        const key = id()
        await sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_at,updated_at,order_no,review_state,origin_kind,origin_ref)
          VALUES (${key}::uuid,${tenantId}::uuid,${hat}::uuid,${title},'todo',${created}::timestamptz,${updated}::timestamptz,${kind === 'proposal' ? ++order : null},
            ${kind === 'proposal' ? 'not_reviewed' : null},${kind === 'plain' ? null : 'other'},${kind === 'dev' ? 'dev:commitment:lane-a:' + key : null})`.execute(trx)
        return key
      }
      for (let index = 0; index < 3; index++) await task('Aufgabe ' + index, before, 'plain')
      for (let index = 0; index < 7; index++) await task('Vorschlag ' + index, index < 2 ? inside : before, 'proposal')
      for (let index = 0; index < 2; index++) await task('Zusage ' + index, before, 'dev')
      await task('Zu alt', before, 'proposal', before)
      // AI may not use this one. Not even a number says that it exists.
      const hidden = await task('VERBORGEN', inside, 'proposal')
      await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'task',${hidden}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`.execute(trx)
    })
  }, 120_000)
  afterAll(async () => { await cleanupTenant(fixtures, tenantId).catch(() => undefined); await fixtures.destroy(); await closeDatabase() })

  const stock = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM task t WHERE t.tenant_id=${tenantId}::uuid AND t.updated_at >= ${dateRange.from}::timestamptz
    AND t.updated_at < ${dateRange.to}::timestamptz AND NOT EXISTS (SELECT 1 FROM object_ref r WHERE r.tenant_id=t.tenant_id AND r.object_id=t.id AND r.no_ai_usage)`.execute(fixtures)).rows[0]!.n)

  it.each(['changes', 'changes_digest'] as const)('%s adds up to what changed in the table, on every page', async mode => {
    const { rows, first, last } = await all(mode)
    expect(new Set(rows.map(row => (row.read as { record_ref: string }).record_ref)).size).toBe(rows.length)
    for (const page of [first, last]) {
      const { total_count: total, not_listed: rest } = (page.meta as unknown as Counted).stores.tasks
      expect(total).toBe(rows.length)
      expect(total + (rest?.proposals ?? 0) + (rest?.development_commitments ?? 0)).toBe(await stock())
    }
    expect(JSON.stringify([rows, first.meta])).not.toContain('VERBORGEN')
  })

  it('counts the proposals in the digest with the way to them, and lists each of them there', async () => {
    const digest = await all('changes_digest'), said = digest.first.meta.limitations.join('\n')
    expect(digest.rows).toHaveLength(3)
    expect(said).toContain('7 proposals in the inbox of a project changed in this time, too, 2 of them new.')
    expect(said).toContain('read_mode changes, stores ["tasks"]')
    expect(said).toContain('2 development commitments changed in this time, too, and are not listed.')
    const { rows } = await all('changes')
    expect(rows.filter(row => String(row.state).startsWith('proposal in the inbox'))).toHaveLength(7)
    expect(rows).toHaveLength(10)
  })

  it('names the areas that no list of changes covers', async () => {
    for (const mode of ['changes', 'changes_digest'] as const)
      expect((await read(mode)).meta.limitations.join('\n')).toContain('Not part of this list: mail, appointments, files, chats, contacts and companies.')
  })
})
