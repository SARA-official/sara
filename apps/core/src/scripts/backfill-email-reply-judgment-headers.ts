import { sql } from 'kysely'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { EmailReplyJudgmentService } from '../services/EmailReplyJudgmentService'
import { emailMessageCorrespondencePredicate, emailMessageKindSql } from '../services/MailIdentityService'

// Manual Demo-only operation. Execution is an integration step, not part of deployment.
const TENANT = '00000000-0000-4000-8000-000000000001'
const TARGET = '127.0.0.1:55322/postgres'
const BATCH_SIZE = 200

async function main() {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--dry-run') || args.length > 1) throw new Error('Usage: backfill-email-reply-judgment-headers.ts [--dry-run]')
  const dryRun = args.includes('--dry-run')
  const url = new URL(process.env.DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash ||
      `${url.hostname}:${url.port || '5432'}${url.pathname}` !== TARGET) throw new Error('Expected isolated Demo database')
  suppressDatabaseQueryLog()
  const db = getDatabase()
  let cursor = '00000000-0000-0000-0000-000000000000'
  let candidates = 0
  let written = 0
  try {
    await runWithDatabaseTenantContext({ tenantId: TENANT }, async () => {
      while (true) {
        const result = await db.transaction().execute(async trx => {
          const identity = await sql<{ name: string }>`select current_database() as name`.execute(trx)
          if (identity.rows[0]?.name !== 'postgres') throw new Error('Database identity mismatch')
          const rows = await trx.selectFrom('email_message as message').selectAll('message')
            .where('message.tenant_id', '=', TENANT)
            .where('message.id', '>', cursor)
            .where(emailMessageCorrespondencePredicate('message'))
            .where(sql<boolean>`${emailMessageKindSql('message')} = 'received'`)
            .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM email_reply_judgment j WHERE j.tenant_id = message.tenant_id AND j.email_id = message.id)`)
            .where(sql<boolean>`EXISTS (
              SELECT 1 FROM (
                SELECT lower(h->>'name') AS name, trim(h->>'value') AS value
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(message.raw_headers) = 'array' THEN message.raw_headers ELSE '[]'::jsonb END) h
                UNION ALL
                SELECT lower(key), trim(value) FROM jsonb_each_text(CASE WHEN jsonb_typeof(message.raw_headers) = 'object' THEN message.raw_headers ELSE '{}'::jsonb END)
              ) header WHERE header.name = 'auto-submitted'
                AND lower(header.value) IN ('auto-replied', 'auto-generated')
            )`)
            .orderBy('message.id').limit(BATCH_SIZE).execute()
          let inserted = 0
          if (!dryRun) {
            const service = new EmailReplyJudgmentService(trx)
            for (const message of rows) if (await service.recordObserved({ message })) inserted++
          }
          return { rows, inserted }
        })
        candidates += result.rows.length
        written += result.inserted
        if (result.rows.length < BATCH_SIZE) break
        cursor = result.rows[result.rows.length - 1]!.id
      }
    })
    process.stdout.write(`${JSON.stringify({ mode: dryRun ? 'dry-run' : 'execute', tenant_id: TENANT, candidates, written })}\n`)
  } finally {
    await db.destroy()
  }
}

main().catch(() => { process.stderr.write('EMAIL_REPLY_JUDGMENT_BACKFILL_FAILED\n'); process.exitCode = 1 })
