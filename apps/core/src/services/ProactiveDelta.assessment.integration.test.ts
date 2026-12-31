import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { readProactiveMailAssessments } from './ProactiveDelta'

let db: Kysely<Database>
beforeAll(() => { db = createTestDb() })
afterAll(async () => { await db?.destroy() })

it('scopes the bundled native and urgent query to current authorized mail and recipient-specific Infos', async () => {
  const rollback = new Error('ROLLBACK_914_SCOPE_FIXTURE')
  try {
    await db.transaction().execute(async trx => {
      const tenantA = id(), tenantB = id(), owner = id(), other = id()
      await ensureTenant(trx, tenantA)
      await ensureTenant(trx, tenantB)
      await sql`INSERT INTO auth.users (id,email) VALUES
        (${owner}::uuid,${`assessment-${owner}@test.example.com`}),
        (${other}::uuid,${`assessment-${other}@test.example.com`})`.execute(trx)
      await sql`INSERT INTO user_roles (user_id,tenant_id,role) VALUES
        (${owner}::uuid,${tenantA}::uuid,'admin'),(${other}::uuid,${tenantA}::uuid,'user'),
        (${owner}::uuid,${tenantB}::uuid,'admin')`.execute(trx)
      const ownedAccount = await createIntegrationAccount(trx, { tenantId: tenantA, userId: owner })
      const otherAccount = await createIntegrationAccount(trx, { tenantId: tenantA, userId: other })
      const foreignAccount = await createIntegrationAccount(trx, { tenantId: tenantB, userId: owner })
      const pausedAccount = await createIntegrationAccount(trx, { tenantId: tenantA, userId: owner })
      await trx.updateTable('integration_account').set({ status: 'paused' }).where('id', '=', pausedAccount).execute()
      const fresh = await createEmailMessage(trx, { tenantId: tenantA, userId: owner, accountId: ownedAccount })
      const stale = await createEmailMessage(trx, { tenantId: tenantA, userId: owner, accountId: ownedAccount })
      const noAI = await createEmailMessage(trx, { tenantId: tenantA, userId: owner, accountId: ownedAccount })
      const privateMail = await createEmailMessage(trx, { tenantId: tenantA, userId: other, accountId: otherAccount })
      const foreignMail = await createEmailMessage(trx, { tenantId: tenantB, userId: owner, accountId: foreignAccount })
      const pausedMail = await createEmailMessage(trx, { tenantId: tenantA, userId: owner, accountId: pausedAccount })
      const hash = 'a'.repeat(64)
      for (const mail of [fresh, stale, noAI, privateMail, foreignMail, pausedMail]) {
        const tenantId = mail === foreignMail ? tenantB : tenantA
        const userId = mail === privateMail ? other : owner
        await sql`INSERT INTO object_ref (tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage)
          VALUES (${tenantId}::uuid,'email_message',${mail}::uuid,'provider_synced',${hash},${mail === noAI})`.execute(trx)
        await sql`INSERT INTO email_message_assessment
          (tenant_id,email_message_id,user_id,source_hash,status,important,urgent,reason,needs_decision)
          VALUES (${tenantId}::uuid,${mail}::uuid,${userId}::uuid,${mail === stale ? 'b'.repeat(64) : hash},
            'complete',true,true,'TEST 9.14 scope proof',false)`.execute(trx)
      }
      // Another reader's receipt must never label the owner's mail as already sent to the owner.
      await sql`INSERT INTO user_notification (tenant_id,user_id,type,severity,title,dedupe_key)
        VALUES (${tenantA}::uuid,${other}::uuid,'sara.info','info','TEST 9.14 receipt',${`sara.info:email_message:${fresh}`})`.execute(trx)
      const clock = new Date()
      const page = { from: new Date(clock.getTime() - 60_000).toISOString(), through: new Date(clock.getTime() + 60_000).toISOString(), cursor: null }
      const nativeRefs = [stale, noAI, privateMail, foreignMail, pausedMail].map(mail => `email_message:${mail}`)
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SELECT set_config('app.tenant_id',${tenantA},true),set_config('app.user_id',${owner},true),
        set_config('app.tenant_role','admin',true),set_config('app.is_platform_admin','false',true)`.execute(trx)
      const result = await readProactiveMailAssessments(trx, tenantA, owner, nativeRefs, page)
      expect([...result.byRef.keys()].sort()).toEqual([fresh, stale].map(mail => `email_message:${mail}`).sort())
      expect(result.byRef.get(`email_message:${stale}`)?.status).toBeNull()
      expect(result.byRef.get(`email_message:${fresh}`)?.info_sent).toBe(false)
      expect(result.urgentRefs).toEqual([`email_message:${fresh}`])
      expect(result.urgentTotal).toBe(1)
      await sql`INSERT INTO user_notification (tenant_id,user_id,type,severity,title,dedupe_key)
        VALUES (${tenantA}::uuid,${owner}::uuid,'sara.info','info','TEST 9.14 owner receipt',${`sara.info:email_message:${fresh}`})`.execute(trx)
      const withReceipt = await readProactiveMailAssessments(trx, tenantA, owner, nativeRefs, page)
      expect(withReceipt.byRef.get(`email_message:${fresh}`)?.info_sent).toBe(true)
      throw rollback
    })
  } catch (error) { if (error !== rollback) throw error }
})
