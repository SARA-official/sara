import { readFile, rename, writeFile } from 'node:fs/promises'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { tenantContextProof } from '../config/tenant-context-pool'
import type { Database } from '../config/database'
import { EMAIL_INDEX_INQUIRY_SHA256 } from '../services/email-index/EmailIndexInquiry'
import { emailIndexSources } from '../services/email-index/EmailIndexSource'

// Explicit operator invocation only. Each committed page has its own durable cursor.
// Usage: DATABASE_URL=... tsx backfill-email-index-revisions.ts TENANT USER STATE_FILE [BATCH_SIZE]
async function main() {
const [tenantId, userId, stateFile, batchArg = '25'] = process.argv.slice(2)
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const batchSize = Number(batchArg)
if (!tenantId || !userId || !uuid.test(tenantId) || !uuid.test(userId) || !stateFile ||
    !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000 || !process.env.DATABASE_URL) {
  throw new Error('Expected TENANT USER STATE_FILE [BATCH_SIZE 1..5000] and DATABASE_URL')
}
const target = new URL(process.env.DATABASE_URL)
if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.hostname !== '127.0.0.1' ||
    target.port !== '55322' || target.pathname !== '/postgres' || target.search || target.hash) {
  throw new Error('Backfill requires the Demo database at 127.0.0.1:55322/postgres')
}
const scope = { tenantId, userId }
type State = { tenantId:string; userId:string; cursor:string|null; done:boolean }
let state:State
try {
  state = JSON.parse(await readFile(stateFile, 'utf8')) as State
  if (state.tenantId !== tenantId || state.userId !== userId ||
      (state.cursor !== null && !uuid.test(state.cursor)) || typeof state.done !== 'boolean') {
    throw new Error('Cursor state does not match this tenant and user')
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  state = { tenantId, userId, cursor:null, done:false }
}
const db = new Kysely<Database>({ dialect:new PostgresDialect({ pool:new Pool({ connectionString:process.env.DATABASE_URL, max:1 }) }) })
try {
  while (!state.done) {
    const started = Date.now()
    const page = await db.transaction().execute(async trx => {
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SET LOCAL transaction_timeout = '9s'`.execute(trx)
      await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
      await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
      await sql`SELECT set_config('app.tenant_id',${tenantId},true),set_config('app.user_id',${userId},true),
        set_config('app.tenant_role','admin',true),set_config('app.is_platform_admin','false',true),
        set_config('app.tenant_proof',${tenantContextProof(tenantId, userId, 'admin')},true)`.execute(trx)
      const ids = (await sql<{id:string}>`SELECT email_message_id AS id FROM public.email_index_classification
        WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid
          ${state.cursor ? sql`AND email_message_id>${state.cursor}::uuid` : sql``}
        ORDER BY email_message_id LIMIT ${batchSize}`.execute(trx)).rows.map(row => row.id)
      if (!ids.length) return {cursor:state.cursor, done:true, checked:0, updated:0}
      const idsSql=sql.join(ids.map(id=>sql`${id}::uuid`))
      // Row locks serialize concurrent source changes with revision installation and hash calculation.
      await sql`SELECT id FROM public.email_message WHERE tenant_id=${tenantId}::uuid
        AND user_id=${userId}::uuid AND id IN (${idsSql}) ORDER BY id FOR UPDATE`.execute(trx)
      await sql`SELECT email_message_id FROM public.email_index_classification
        WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid
          AND email_message_id IN (${idsSql}) ORDER BY email_message_id FOR UPDATE`.execute(trx)
      const current=(await emailIndexSources(scope,new Date('9999-01-01T00:00:00Z'),
        {ids,limit:ids.length,classificationOnly:true}).execute(trx)).rows
      let updated=0
      for (const source of current) {
        const installed=await sql<{revision:string}>`UPDATE public.email_message m
          SET email_index_source_revision=COALESCE(m.email_index_source_revision,gen_random_uuid())
          WHERE m.tenant_id=${tenantId}::uuid AND m.user_id=${userId}::uuid AND m.id=${source.id}::uuid
            AND EXISTS (SELECT 1 FROM public.email_index_classification c
              WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.email_message_id=m.id
                AND c.source_hash=${source.source_hash} AND c.sender_kind=${source.sender_kind})
          RETURNING m.email_index_source_revision AS revision`.execute(trx)
        const revision=installed.rows[0]?.revision
        if (!revision) continue
        const result=await sql`UPDATE public.email_index_classification SET source_revision=${revision}::uuid,
          inquiry_version=${EMAIL_INDEX_INQUIRY_SHA256},source_owner_address=${source.owner_address}
          WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND email_message_id=${source.id}::uuid
            AND source_hash=${source.source_hash} AND sender_kind=${source.sender_kind}`.execute(trx)
        updated+=Number(result.numAffectedRows ?? 0)
      }
      if (Date.now()-started >= 9000) throw new Error('Page exceeded time budget; retry with a smaller batch')
      return {cursor:ids[ids.length-1]!,done:false,checked:ids.length,updated}
    })
    state={tenantId,userId,cursor:page.cursor,done:page.done}
    const temporary=`${stateFile}.tmp`
    await writeFile(temporary,JSON.stringify(state)+'\n',{mode:0o600})
    await rename(temporary,stateFile)
    process.stdout.write(`checked=${page.checked} updated=${page.updated} cursor=${state.cursor ?? 'start'} done=${state.done}\n`)
  }
} finally {
  await db.destroy()
}

}
main().catch(error => { process.stderr.write(`${String(error)}\n`); process.exitCode=1 })
