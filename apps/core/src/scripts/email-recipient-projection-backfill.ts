import { sql } from 'kysely'
import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

// Every batch commits its cursor with the source updates; an interrupted run resumes there.
async function main(): Promise<void> {
  const tenantId = process.argv[2]
  const limit = Number(process.argv[3] ?? 500)
  if (!tenantId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId) ||
      !Number.isInteger(limit) || limit < 1 || limit > 5000) {
    throw new Error('Usage: email-recipient-projection-backfill <tenant-uuid> [batch-size 1..5000]')
  }
  await runWithDatabaseTenantContext({ tenantId, tenantRole: 'admin' }, async () => {
    let complete = false
    while (!complete) {
      const result = await getDatabase().transaction().execute(async (trx) => {
      await sql`INSERT INTO public.email_recipient_backfill_checkpoint_v1 (tenant_id)
        VALUES (${tenantId}::uuid) ON CONFLICT (tenant_id) DO NOTHING`.execute(trx)
      const checkpoint = await sql<{ cursor_id: string | null; completed_at: Date | null }>`
        SELECT cursor_id, completed_at FROM public.email_recipient_backfill_checkpoint_v1
         WHERE tenant_id = ${tenantId}::uuid FOR UPDATE`.execute(trx)
      const state = checkpoint.rows[0]
      if (!state) throw new Error('Backfill checkpoint is not visible to this tenant')
      if (state.completed_at) return { scanned: 0, cursor: state.cursor_id, complete: true }
      const batch = await sql<{ id: string }>`
        SELECT id FROM public.email_message
         WHERE tenant_id = ${tenantId}::uuid
           AND (${state.cursor_id}::uuid IS NULL OR id > ${state.cursor_id}::uuid)
           AND recipient_projection_complete IS NOT TRUE
         ORDER BY id LIMIT ${limit} FOR UPDATE`.execute(trx)
      const ids = batch.rows.map((row) => row.id)
      if (ids.length) {
        await sql`UPDATE public.email_message SET recipient_projection_complete = true
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${ids}::uuid[])
            AND recipient_projection_complete IS NOT TRUE`.execute(trx)
      }
      const cursor = ids.at(-1) ?? state.cursor_id
      const complete = ids.length < limit
      await sql`UPDATE public.email_recipient_backfill_checkpoint_v1
        SET cursor_id = ${cursor}::uuid, completed_at = CASE WHEN ${complete} THEN now() ELSE NULL END
        WHERE tenant_id = ${tenantId}::uuid`.execute(trx)
      return { scanned: ids.length, cursor, complete }
      })
      console.log(JSON.stringify({ tenantId, ...result }))
      complete = result.complete
    }
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
}).finally(() => closeDatabase())
