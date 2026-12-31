/**
 * Reconcile live chat message switches on Demo. The maintainer runs --apply after the dry run.
 * pnpm -C apps/core exec tsx src/scripts/backfill-object-ref-ai-context.ts [--dry-run | --apply]
 */
import { sql, type Kysely } from 'kysely'
import { closeDatabase, getDatabase, suppressDatabaseQueryLog, type Database } from '../config/database'
import { getPlatformAdminDatabase } from '../config/platform-admin-pool'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

const BATCH_SIZE = 50

function isDemoUrl(value: string | undefined, role: string): boolean {
  if (!value) return false
  const url = new URL(value)
  return ['postgres:', 'postgresql:'].includes(url.protocol) &&
    url.hostname === '127.0.0.1' && url.port === '55322' && url.pathname === '/postgres' &&
    url.username === role && !url.search && !url.hash
}

function mismatchedRefs(tenantId: string) {
  return sql`
    FROM public.object_ref AS ref
    JOIN public.chat_messages AS message ON message.id = ref.object_id
    JOIN public.chat_threads AS thread ON thread.id = message.thread_id AND thread.tenant_id = ref.tenant_id
    WHERE ref.tenant_id = ${tenantId}::uuid AND ref.object_type = 'chat_message'
      AND message.deleted_at IS NULL
      AND (ref.privacy_flags->'ai_context_enabled') IS DISTINCT FROM to_jsonb(message.ai_context_enabled)
  `
}

async function countMismatches(db: Kysely<Database>, tenantId: string): Promise<number> {
  return db.transaction().setAccessMode('read only').execute(async trx => {
    const result = await sql<{ count: number }>`SELECT count(*)::int AS count ${mismatchedRefs(tenantId)}`
      .execute(trx)
    return result.rows[0]!.count
  })
}

async function applyBatch(db: Kysely<Database>, tenantId: string): Promise<number> {
  return db.transaction().setIsolationLevel('read committed').execute(async trx => {
    // Take the message lock first, as the switch endpoint and registration do.
    const result = await sql`
      WITH batch AS MATERIALIZED (
        SELECT ref.id, message.ai_context_enabled ${mismatchedRefs(tenantId)}
        ORDER BY message.id
        LIMIT ${BATCH_SIZE}
        FOR NO KEY UPDATE OF message
      )
      UPDATE public.object_ref AS ref
      SET privacy_flags = jsonb_set(ref.privacy_flags, '{ai_context_enabled}', to_jsonb(batch.ai_context_enabled))
      FROM batch
      WHERE ref.tenant_id = ${tenantId}::uuid AND ref.id = batch.id
        AND (ref.privacy_flags->'ai_context_enabled') IS DISTINCT FROM to_jsonb(batch.ai_context_enabled)
    `.execute(trx)
    return Number(result.numAffectedRows)
  })
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--dry-run' && args[0] !== '--apply')) {
    process.stderr.write('Use --dry-run or --apply.\n')
    process.exitCode = 1
    return
  }
  const apply = args[0] === '--apply'
  if (getCapturedRuntimeEnvironment() !== 'demo' || !isDemoUrl(process.env.DATABASE_URL, 'sara_app') ||
      !isDemoUrl(process.env.PLATFORM_ADMIN_DATABASE_URL, 'sara_platform_admin')) {
    process.stderr.write('The governed Demo database and its app and platform admin roles are required.\n')
    process.exitCode = 1
    return
  }

  suppressDatabaseQueryLog()
  try {
    const tenants = await getPlatformAdminDatabase().db.transaction().setAccessMode('read only')
      .execute(trx => trx.selectFrom('tenant').select('id').orderBy('id').execute())
    if (!tenants.length) throw new Error('No Demo tenants were visible to the platform admin role.')

    const db = getDatabase()
    let updated = 0
    let remaining = 0
    for (const { id: tenantId } of tenants) {
      await runWithDatabaseTenantContext({ tenantId, tenantRole: 'platform_worker' }, async () => {
        if (apply) {
          let batchSize: number
          do {
            batchSize = await applyBatch(db, tenantId)
            updated += batchSize
          } while (batchSize > 0)
        }
        remaining += await countMismatches(db, tenantId)
      })
    }

    process.stdout.write(`${JSON.stringify(apply ? { updated, remaining } : { mismatches: remaining })}\n`)
    if (apply && remaining !== 0) process.exitCode = 1
  } finally {
    await closeDatabase()
  }
}

main().catch((error: unknown) => {
  const code = error && typeof error === 'object' && 'code' in error &&
    typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : ''
  process.stderr.write(`Chat message reference backfill failed${code}.\n`)
  process.exitCode = 1
})
