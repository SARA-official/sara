/** People, a filled project and a login token for one real start of Core; see boot-check.sh. */
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'

async function main() {
  const admin = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  await admin.connect()
  const people = []
  for (const name of ['Boot', 'Foreign']) {
    const [tenantId, userId] = [randomUUID(), randomUUID()]
    const email = `${userId}@tenant-isolation.invalid`
    await admin.query('INSERT INTO tenant (id, name) VALUES ($1, $2)', [tenantId, `TEST ${name} ${tenantId}`])
    await admin.query(`INSERT INTO hats (tenant_id, name) VALUES ($1, 'Fallback')`, [tenantId])
    await admin.query(`INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())`, [userId, email])
    await admin.query(`INSERT INTO user_profiles (id, user_id, email, tenant_id, role, full_name) VALUES ($1, $1, $2, $3, 'admin', 'Test Owner')
      ON CONFLICT (user_id) DO UPDATE SET tenant_id = excluded.tenant_id, role = excluded.role, full_name = excluded.full_name`, [userId, email, tenantId])
    await admin.query(`INSERT INTO user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')`, [userId, tenantId])
    const token = jwt.sign({ sub: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenantId } },
      process.env.SUPABASE_JWT_SECRET!, { expiresIn: '1h', issuer: process.env.SUPABASE_JWT_ISSUER })
    people.push({ tenantId, token })
  }
  await admin.end()
  const topics = Array.from({ length: 48 }, (_, n) => ({
    key: `t${n}`, name: `Thema ${n}`, label: n < 12 ? 'Hauptkategorie' : 'Thema',
    places: n < 12 ? [] : [`t${n % 12}`, ...(n % 9 === 0 ? [`t${(n + 5) % 12}`] : [])], stand: n % 3 === 0 ? `Stand ${n}` : undefined,
  }))
  const milestones = Array.from({ length: 40 }, (_, n) => ({ key: `m${n}`, title: `Meilenstein ${n}`, topic: `t${n % 48}`, target: '5 von 5', current: '1 von 5' }))
  const orders = Array.from({ length: 190 }, (_, n) => ({
    key: `o${n}`, title: `Vorschlag ${n}`, ...(n % 2 ? { milestone: `m${n % 40}` } : { topic: `t${n % 48}` }), why: 'Warum', what: 'Was', how: 'Wie',
    checks: ['eins', 'zwei', 'drei', 'vier'], tags: [`Tag ${n % 6}`], cards: [{ id: `${n % 30}.${n}`, title: `Karte ${n}` }], after: n % 10 === 9 ? [`o${n - 1}`] : [],
  }))
  const out = process.argv[2]!
  writeFileSync(`${out}/import.json`, JSON.stringify({ format: 'sara.work-import.v1', project: 'SARA', topics, milestones, orders }))
  writeFileSync(`${out}/people.json`, JSON.stringify(people), { mode: 0o600 })
}
void main()
