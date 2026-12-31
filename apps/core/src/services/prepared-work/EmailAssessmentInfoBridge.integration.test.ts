import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'

let db: Kysely<Database>
beforeAll(() => { db = createTestDb() })
afterAll(async () => { await db?.destroy() })

/** The managed Schema V1 lifecycle applies Flyway migrations before this isolated fixture. */
it('installs the assessment table with one row per source hash and forced tenant RLS', async () => {
  const rollback = new Error('ROLLBACK_ASSESSMENT_FIXTURE')
  try {
    await db.transaction().execute(async trx => {
      const tenantA = id(), tenantB = id(), userId = id()
      await ensureTenant(trx, tenantA)
      await ensureTenant(trx, tenantB)
      await sql`INSERT INTO auth.users (id,email) VALUES (${userId}::uuid,${`assessment-${userId}@test.example.com`})`.execute(trx)
      await sql`INSERT INTO user_roles (user_id,tenant_id,role)
        VALUES (${userId}::uuid,${tenantA}::uuid,'admin'),(${userId}::uuid,${tenantB}::uuid,'admin')`.execute(trx)
      const accountA = await createIntegrationAccount(trx, { tenantId: tenantA, userId })
      const accountB = await createIntegrationAccount(trx, { tenantId: tenantB, userId })
      const messageA = await createEmailMessage(trx, { tenantId: tenantA, userId, accountId: accountA })
      const messageB = await createEmailMessage(trx, { tenantId: tenantB, userId, accountId: accountB })
      const hash = 'a'.repeat(64)
      const catalog = (await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean; owner: string; can_delete: boolean }>`
        SELECT c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner) AS owner,
          has_table_privilege('sara_app','public.email_message_assessment','DELETE') AS can_delete
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname='email_message_assessment'
      `.execute(trx)).rows[0]
      expect(catalog).toEqual({ relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin', can_delete: false })
      const insert = (tenantId: string, messageId: string) => sql`
        INSERT INTO email_message_assessment
          (tenant_id,email_message_id,user_id,source_hash,status)
        VALUES (${tenantId}::uuid,${messageId}::uuid,${userId}::uuid,${hash},'unavailable')
      `.execute(trx)
      await insert(tenantA, messageA)
      await insert(tenantB, messageB)
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SELECT set_config('app.tenant_id',${tenantA},true),set_config('app.user_id',${userId},true),
        set_config('app.tenant_role','admin',true),set_config('app.is_platform_admin','false',true)`.execute(trx)
      expect((await sql<{ email_message_id: string }>`SELECT email_message_id FROM email_message_assessment`.execute(trx)).rows)
        .toEqual([{ email_message_id: messageA }])
      await sql`SAVEPOINT denied_write`.execute(trx)
      await expect(insert(tenantB, messageB)).rejects.toMatchObject({ code: '42501' })
      await sql`ROLLBACK TO SAVEPOINT denied_write`.execute(trx)
      await sql`SAVEPOINT duplicate_write`.execute(trx)
      await expect(insert(tenantA, messageA)).rejects.toMatchObject({ code: '23505' })
      await sql`ROLLBACK TO SAVEPOINT duplicate_write`.execute(trx)
      await sql`SAVEPOINT foreign_mail`.execute(trx)
      await expect(insert(tenantA, messageB)).rejects.toMatchObject({ code: '23503' })
      await sql`ROLLBACK TO SAVEPOINT foreign_mail`.execute(trx)
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
})
