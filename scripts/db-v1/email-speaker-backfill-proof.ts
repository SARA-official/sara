import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { Database } from '../../apps/core/src/config/database'

async function main() {
  assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
  assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
  assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')
  const databaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
  assert.ok(databaseUrl)
  const target = new URL(databaseUrl)
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.port, '25432')
  assert.match(target.pathname, /^\/sara_test_run_[a-z0-9_]+$/)
  // Runtime imports and their lazy pools may only see this dedicated test run database.
  process.env.DATABASE_URL = databaseUrl
  const { EmailSpeakerViewBackfillService } =
    await import('../../apps/core/src/services/EmailSpeakerViewBackfillService')
  const { runWithDatabaseTenantContext } =
    await import('../../apps/core/src/services/DatabaseTenantContext')
  const { closeDatabase, suppressDatabaseQueryLog } =
    await import('../../apps/core/src/config/database')
  suppressDatabaseQueryLog()
  const admin = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: databaseUrl, max: 1 }) }),
  })
  const tenant = '11111111-1111-4111-8111-111111111111'
  const user = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
  const otherUser = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
  const account = randomUUID()
  const blockedThread = randomUUID()
  const prefix = randomUUID().slice(0, 24)
  const ids = Array.from(
    { length: 8 },
    (_, index) => `${prefix}${String(index + 1).padStart(12, '0')}`
  )
  const admitted = [ids[0], ids[2], ids[4], ids[6], ids[7]]
  const excluded = [ids[1], ids[3], ids[5]]
  const scope = { tenantId: tenant, userId: user, sourceAccountId: account }
  const app = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString: databaseUrl,
        max: 1,
        options: `-c role=sara_app -c app.tenant_id=${tenant} -c app.user_id=${user} -c app.is_platform_admin=false`,
      }),
    }),
  })
  const run = <T>(fn: () => Promise<T>) =>
    runWithDatabaseTenantContext(
      {
        tenantId: tenant,
        userId: user,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      fn
    )
  try {
    const identity = (
      await sql<{ database: string; identity: string }>`SELECT current_database() AS database,
      identity FROM public.sara_test_server_identity WHERE singleton`.execute(admin)
    ).rows[0]
    assert.deepEqual(identity, {
      database: target.pathname.slice(1),
      identity: 'sara-local-postgres-test-v1',
    })
    await admin.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.is_platform_admin','true',true)`.execute(trx)
      await sql`INSERT INTO public.integration_account(id,tenant_id,user_id,provider,account_email,account_label,provider_account_id)
        VALUES(${account}::uuid,${tenant}::uuid,${user}::uuid,'microsoft','alice@work.invalid','TEST 1.77 backfill',${`test-backfill-${account}`})`.execute(
        trx
      )
      await sql`INSERT INTO public.email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
        VALUES(${blockedThread}::uuid,${tenant}::uuid,${user}::uuid,'microsoft',${account}::uuid,'TEST-parent-no-ai',now())`.execute(
        trx
      )
      for (const [index, id] of ids.entries()) {
        const html = `<div>TEST synthetic answer ${index + 1} 😀.</div><div>Regards</div><div>Ben Fiction</div>`
        const legacy = `TEST legacy locator ${index + 1}`
        const hash = createHash('sha256').update(legacy).digest('hex')
        await sql`INSERT INTO public.email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,subject,
          body_html,body_text,body_clean_text,body_hash,from_email_norm,from_name,sent_at,direction,message_kind,provider_state,folder_role)
          VALUES(${id}::uuid,${tenant}::uuid,${index === 3 ? otherUser : user}::uuid,${index === 5 ? blockedThread : null}::uuid,
            'microsoft',${account}::uuid,${`TEST-backfill-${index}`},'TEST 1.77 isolated backfill',
            ${html},NULL,${legacy},${hash},'ben@reply.invalid','Ben Fiction','2026-11-03T08:00:00Z','inbound','received','active','inbox')`.execute(
          trx
        )
      }
      await sql`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
        VALUES(${tenant}::uuid,'email_message',${ids[1]}::uuid,'TEST-no-ai',true),
          (${tenant}::uuid,'email_thread',${blockedThread}::uuid,'TEST-parent-no-ai',true)`.execute(
        trx
      )
    })
    const appIdentity = (
      await sql<{ role: string; tenant: string; user_id: string; admin: string }>`SELECT
      current_user AS role,current_setting('app.tenant_id') AS tenant,current_setting('app.user_id') AS user_id,
      current_setting('app.is_platform_admin') AS admin`.execute(app)
    ).rows[0]
    assert.deepEqual(appIdentity, { role: 'sara_app', tenant, user_id: user, admin: 'false' })
    const forced = (
      await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        AND c.relname IN ('email_message_speaker_view','email_message_segment')
        AND c.relrowsecurity AND c.relforcerowsecurity`.execute(admin)
    ).rows[0].n
    assert.equal(forced, 2)
    const sourceSnapshot = async () =>
      (
        await sql`SELECT id,body_html,body_text,body_clean_text,body_hash,
      updated_at::text AS exact_updated_at FROM public.email_message
      WHERE tenant_id=${tenant}::uuid AND id=ANY(${ids}::uuid[]) ORDER BY id`.execute(admin)
      ).rows
    const storedSnapshot = async () =>
      (
        await sql`SELECT view.id,view.email_message_id,view.source_hash,view.segments_hash,
      COALESCE((SELECT jsonb_agg(jsonb_build_array(segment.id,segment.index,segment.text_hash) ORDER BY segment.index)
        FROM public.email_message_segment segment WHERE segment.tenant_id=view.tenant_id AND segment.view_id=view.id),'[]'::jsonb) AS segments
      FROM public.email_message_speaker_view view WHERE view.tenant_id=${tenant}::uuid
        AND view.source_account_id=${account}::uuid ORDER BY view.email_message_id,view.id`.execute(
          admin
        )
      ).rows
    const before = await sourceSnapshot()
    assert.equal(before.length, ids.length)
    const service = new EmailSpeakerViewBackfillService(app)
    await run(() =>
      app.transaction().execute(async (trx) => {
        await assert.rejects(
          new EmailSpeakerViewBackfillService(trx).applyBatch(scope),
          /EMAIL_SPEAKER_BACKFILL_REQUIRES_PER_SOURCE_COMMITS/
        )
      })
    )
    const first = await run(() => service.applyBatch(scope, { batchSize: 1 }))
    assert.equal(first.status, 'complete')
    assert.equal(first.completed_sources, 1)
    assert.equal(first.persisted_sources, 1)
    assert.equal(first.next_cursor, admitted[0])
    assert.equal(first.has_more, true)
    // Another connection observes the complete committed first source before continuation.
    const committedFirst = await storedSnapshot()
    assert.equal(committedFirst.length, 1)
    assert.equal(committedFirst[0].email_message_id, admitted[0])
    assert.ok(Array.isArray(committedFirst[0].segments) && committedFirst[0].segments.length > 0)
    const controller = new AbortController()
    controller.abort()
    const interrupted = await run(() =>
      service.applyBatch(scope, {
        after: first.next_cursor,
        batchSize: 2,
        signal: controller.signal,
      })
    )
    assert.equal(interrupted.status, 'blocked')
    assert.equal(interrupted.blocking_code, 'EMAIL_SPEAKER_BACKFILL_INTERRUPTED')
    assert.equal(interrupted.completed_sources, 0)
    assert.equal(interrupted.persisted_sources, 0)
    assert.equal(interrupted.next_cursor, first.next_cursor)
    assert.equal(interrupted.has_more, true)
    assert.deepEqual(await storedSnapshot(), committedFirst)
    // Simulate process restart: a new service instance only receives the durable last cursor.
    const resumed = new EmailSpeakerViewBackfillService(app)
    let cursor = interrupted.next_cursor
    let completed = first.completed_sources
    let pages = 1
    for (;;) {
      const batch = await run(() => resumed.applyBatch(scope, { after: cursor, batchSize: 2 }))
      assert.equal(batch.status, 'complete')
      completed += batch.completed_sources
      pages++
      if (!batch.has_more) break
      assert.ok(batch.next_cursor && batch.next_cursor !== cursor)
      cursor = batch.next_cursor
    }
    assert.equal(completed, admitted.length)
    const firstPass = await storedSnapshot()
    assert.deepEqual(
      firstPass.map((row) => row.email_message_id),
      admitted
    )
    assert.ok(firstPass.every((row) => !excluded.includes(String(row.email_message_id))))
    cursor = null
    let repeated = 0
    let repeatedPersisted = 0
    let repeatedUnchanged = 0
    for (;;) {
      const batch = await run(() => resumed.applyBatch(scope, { after: cursor, batchSize: 2 }))
      assert.equal(batch.status, 'complete')
      repeated += batch.completed_sources
      repeatedPersisted += batch.persisted_sources
      repeatedUnchanged += batch.unchanged_sources
      if (!batch.has_more) break
      assert.ok(batch.next_cursor && batch.next_cursor !== cursor)
      cursor = batch.next_cursor
    }
    assert.equal(repeated, admitted.length)
    assert.equal(repeatedPersisted, 0)
    assert.equal(repeatedUnchanged, admitted.length)
    assert.deepEqual(await storedSnapshot(), firstPass)
    assert.deepEqual(await sourceSnapshot(), before)
    console.log(
      JSON.stringify({
        schema_v1: true,
        runtime_role: 'sara_app',
        forced_rls_tables: forced,
        admitted_sources: admitted.length,
        excluded_sources: excluded.length,
        completed_sources: completed,
        committed_pages: pages,
        interrupted_cursor_retained: true,
        resumed_without_omissions: true,
        repeat_new_view_rows: 0,
        repeat_new_segment_rows: 0,
        stable_view_and_segment_ids: true,
        original_html_clean_text_hash_and_exact_timestamp_unchanged: true,
        no_ai_and_other_owner_denied: true,
        outer_transaction_denied: true,
      })
    )
  } finally {
    await app.destroy()
    await admin.destroy()
    await closeDatabase()
  }
}
main().catch((error) => {
  // Do not emit SQL errors with parameters, URLs or arbitrary runtime error prose.
  console.error(
    error instanceof assert.AssertionError ? error.message : 'email speaker backfill proof failed'
  )
  process.exitCode = 1
})
