import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { matchesSearchActor } from '../../../db/operations/knowledgeOriginals'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import { ChatReadGatewayService } from '../../../services/retrieval/ChatReadGatewayService'
import { asTheReader } from './previousReader'

const tenantId = id(), admin = createTestDb()
let db: Kysely<Database>
const owner = id(), other = id()

async function person(userId: string, role: string) {
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,${role})`.execute(admin)
  await sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role,is_active)
    VALUES (${userId}::uuid,${userId}::uuid,${userId + '@example.test'},'TEST',${tenantId}::uuid,'user',true)
    ON CONFLICT (user_id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id, is_active=true`.execute(admin)
}

beforeAll(async () => {
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  await person(owner, 'admin')
  await person(other, 'user')
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

const as = <T>(userId: string, tenantRole: string, work: () => T) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole, isPlatformAdmin: false }, work)

it.each([[owner, 'admin', other], [other, 'user', owner]] as const)(
  'checks knowledge, private messages and NoAI under the reader’s own role (%s, %s)', async (userId, role, peer) => {
    const thread = id(), open = id(), closed = id()
    await sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
      VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'Test','private')`.execute(admin)
    await sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES
      (${open}::uuid,${thread}::uuid,'user','Open'),(${closed}::uuid,${thread}::uuid,'user','Closed')`.execute(admin)
    await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_message',${closed}::uuid,${'a'.repeat(64)},true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`.execute(admin)
    const actor = { tenantId, userId, workspace: TENANT_WORKSPACE_KEY, area: 'knowledge' as const }
    const allowed = async (tx: Kysely<Database>) =>
      (await sql<{ ok: boolean }>`SELECT ${matchesSearchActor(actor)} AS ok`.execute(tx)).rows[0]!.ok
    const refs = [open, closed].map(value => 'chat_message:' + value)
    await as(userId, 'worker', () => db.transaction().execute(async tx => {
      expect(await allowed(tx)).toBe(false)
      await asTheReader(tx, { tenantId, actorId: userId }, async () => {
        expect(await allowed(tx)).toBe(true)
        expect((await sql<{ role: string }>`SELECT public.app_current_tenant_role() AS role`.execute(tx)).rows[0]!.role).toBe(role)
        expect(await new ChatReadGatewayService(tx).refusedSourceRefs({ tenantId, userId, recordRefs: refs })).toEqual([refs[1]])
      })
      expect(await allowed(tx)).toBe(false)
    }))
    await as(peer, 'worker', () => db.transaction().execute(async tx => {
      expect(await asTheReader(tx, { tenantId, actorId: userId }, () => allowed(tx))).toBe(false)
      expect(await asTheReader(tx, { tenantId, actorId: peer }, () =>
        new ChatReadGatewayService(tx).refusedSourceRefs({ tenantId, userId: peer, recordRefs: refs }))).toEqual(refs)
    }))
  })
