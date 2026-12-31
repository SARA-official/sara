import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { Database } from '../../apps/core/src/config/database'

let stage = 'target'
async function main() {
  assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
  assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
  assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')
  const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
  assert.ok(url)
  const target = new URL(url)
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.port, '25432')
  assert.match(target.pathname, /^\/sara_test_run_[a-z0-9_]+$/)
  process.env.DATABASE_URL = url
  const {
    EmailMessageSpeakerViewService,
    emailSpeakerSourceHashSql,
    emailSpeakerViewInsertSql,
    emailSpeakerSegmentsInsertSql,
  } = await import('../../apps/core/src/services/EmailMessageSpeakerViewService')
  const { segmentEmail } = await import('../../apps/core/src/services/EmailThreadSegmenter')
  const { projectEmailSpeakerView } =
    await import('../../apps/core/src/services/EmailMessageSpeakerView')
  const tenant = '11111111-1111-4111-8111-111111111111'
  const foreignTenant = '22222222-2222-4222-8222-222222222222'
  const user = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
  const account = randomUUID(),
    thread = randomUUID()
  const emails = Array.from({ length: 5 }, () => randomUUID())
  const words = ['astralquartz', 'berrynebula', 'cedarwhistle', 'deltakestrel', 'emberwalrus']
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const body = (word: string) => `<p>TEST ${word}.</p><p>Regards</p><p>Ben Fiction</p>`
  const view = (word: string) =>
    projectEmailSpeakerView(
      segmentEmail({
        bodyHtml: body(word),
        from: { email: 'ben@reply.invalid', name: 'Ben Fiction' },
        sentAt: '2026-11-03T08:00:00Z',
      }),
      { addressRoles: new Map() }
    )
  const makeDb = (appTenant?: string) =>
    new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          connectionString: url,
          max: 1,
          ...(appTenant
            ? {
                options: `-c role=sara_app -c app.tenant_id=${appTenant} -c app.user_id=${user} -c app.is_platform_admin=false`,
              }
            : {}),
        }),
      }),
    })
  const admin = makeDb(),
    app = makeDb(tenant),
    foreign = makeDb(foreignTenant)
  const scope = { tenantId: tenant, userId: user, sourceAccountId: account }
  try {
    stage = 'marker'
    const marker = (
      await sql<{ invoker: boolean; deferred: boolean; initially_deferred: boolean }>`SELECT
      NOT p.prosecdef AS invoker,t.tgdeferrable AS deferred,t.tginitdeferred AS initially_deferred
      FROM pg_proc p JOIN pg_trigger t ON t.tgfoid=p.oid
      WHERE p.oid=to_regprocedure('public.email_message_refresh_search_vector_for_speaker_view_v1()')`.execute(
        admin
      )
    ).rows[0]
    assert.deepEqual(marker, { invoker: true, deferred: true, initially_deferred: true })
    stage = 'seed'
    await admin.transaction().execute(async (tx) => {
      await sql`SELECT set_config('app.is_platform_admin','true',true)`.execute(tx)
      await sql`INSERT INTO public.integration_account(id,tenant_id,user_id,provider,account_email,account_label,provider_account_id)
        VALUES(${account}::uuid,${tenant}::uuid,${user}::uuid,'microsoft','alice@work.invalid','TEST speaker search',${account})`.execute(
        tx
      )
      await sql`INSERT INTO public.email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
        VALUES(${thread}::uuid,${tenant}::uuid,${user}::uuid,'microsoft',${account}::uuid,'TEST-speaker-search-thread','2026-11-03T08:00:00Z')`.execute(
        tx
      )
      for (const [index, id] of emails.entries()) {
        await sql`INSERT INTO public.email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,
          subject,snippet,body_html,body_text,body_clean_text,body_hash,from_email_norm,from_name,from_addr,sent_at,
          direction,message_kind,provider_state,folder_role,updated_at)
          VALUES(${id}::uuid,${tenant}::uuid,${user}::uuid,${thread}::uuid,'microsoft',${account}::uuid,${`TEST-search-${index}`},
            'TEST subjectmarker','snippetmarker',${body(words[index])},NULL,'Legacy locator',${hash('Legacy locator')},
            'ben@reply.invalid','Ben Fiction','{"email":"ben@reply.invalid","name":"frommarker"}'::jsonb,
            '2026-11-03T08:00:00Z','inbound','received','active','inbox','2026-11-01T00:00:00Z')`.execute(
          tx
        )
        await sql`INSERT INTO public.email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename)
          VALUES(${randomUUID()}::uuid,${tenant}::uuid,${user}::uuid,${id}::uuid,'microsoft',${account}::uuid,${`TEST-file-${index}`},'AttachmentmarkerInvoice.pdf')`.execute(
          tx
        )
        await sql`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash,source_version)
          VALUES(${tenant}::uuid,'email_message',${id}::uuid,${hash('legacy-object')},1)`.execute(
          tx
        )
      }
    })
    const mailSnapshot = async () =>
      (
        await sql`SELECT to_jsonb(em)-'search_vector' AS source
      FROM public.email_message em WHERE em.tenant_id=${tenant}::uuid AND em.id=ANY(${emails}::uuid[]) ORDER BY em.id`.execute(
          admin
        )
      ).rows
    const relatedSnapshot = async () => ({
      thread: (
        await sql`SELECT to_jsonb(t) AS source FROM public.email_thread t WHERE t.id=${thread}::uuid`.execute(
          admin
        )
      ).rows,
      refs: (
        await sql`SELECT to_jsonb(r) AS source FROM public.object_ref r WHERE r.tenant_id=${tenant}::uuid
        AND r.object_type='email_message' AND r.object_id=ANY(${emails}::uuid[]) ORDER BY r.object_id`.execute(
          admin
        )
      ).rows,
    })
    const matches = async (id: string, word: string, db = app) =>
      (
        await sql<{ hit: boolean }>`SELECT
      search_vector @@ to_tsquery('simple',${word}) AS hit FROM public.email_message
      WHERE tenant_id=${tenant}::uuid AND id=${id}::uuid`.execute(db)
      ).rows[0]?.hit ?? false
    const sourceHash = async (id: string) =>
      (
        await sql<{ hash: string }>`SELECT ${emailSpeakerSourceHashSql('em')} AS hash
      FROM public.email_message em WHERE tenant_id=${tenant}::uuid AND id=${id}::uuid`.execute(app)
      ).rows[0].hash
    const service = new EmailMessageSpeakerViewService({ db: app })
    const before = await mailSnapshot(),
      relatedBefore = await relatedSnapshot()
    stage = 'html-only-views'
    for (const [index, id] of emails.entries()) {
      assert.equal(await matches(id, words[index]), false)
      const saved = await service.persistCurrentSource({
        ...scope,
        emailId: id,
        sourceHash: await sourceHash(id),
        view: view(words[index]),
      })
      assert.ok(saved)
      assert.equal(await matches(id, `${words[index]}:C`), true)
      for (const term of [
        'subjectmarker:A',
        'snippetmarker:B',
        'frommarker:A',
        'attachmentmarker:D',
        'invoice:D',
      ])
        assert.equal(await matches(id, term), true, term)
    }
    assert.deepEqual(await mailSnapshot(), before)
    assert.deepEqual(await relatedSnapshot(), relatedBefore)
    stage = 'real-owner-refresh-service'
    const { EmailSpeakerSearchRefreshService } =
      await import('../../apps/core/src/services/EmailSpeakerSearchRefreshService')
    const refreshed = await new EmailSpeakerSearchRefreshService(app).applyBatch(scope, {
      batchSize: 10,
    })
    assert.equal(refreshed.status, 'complete')
    assert.equal(refreshed.refreshed_vectors, 5)
    assert.deepEqual(await mailSnapshot(), before)
    assert.deepEqual(await relatedSnapshot(), relatedBefore)
    stage = 'corrupt-latest-no-older-fallback'
    const alternate = projectEmailSpeakerView(
      segmentEmail({
        bodyHtml: body(words[1]),
        from: { email: 'ben@reply.invalid', name: 'Ben Fiction' },
        sentAt: '2026-11-03T08:00:00Z',
      }),
      { addressRoles: new Map([['ben@reply.invalid', 'own']]) }
    )
    const alternateSaved = await service.persistCurrentSource({
      ...scope,
      emailId: emails[1],
      sourceHash: await sourceHash(emails[1]),
      view: alternate,
    })
    assert.ok(alternateSaved)
    await sql`UPDATE public.email_message_speaker_view SET view_hash=${'0'.repeat(64)},observed_at=clock_timestamp()
      WHERE tenant_id=${tenant}::uuid AND id=${alternateSaved.id}::uuid`.execute(app)
    assert.equal(await matches(emails[1], words[1]), false)
    await sql`UPDATE public.email_message_speaker_view SET view_hash=${alternate.view_hash},observed_at=clock_timestamp()
      WHERE tenant_id=${tenant}::uuid AND id=${alternateSaved.id}::uuid`.execute(app)
    assert.equal(await matches(emails[1], words[1]), true)
    assert.deepEqual(await mailSnapshot(), before)
    assert.deepEqual(await relatedSnapshot(), relatedBefore)
    stage = 'owner-and-tenant-denials'
    assert.equal(
      await new EmailMessageSpeakerViewService({ db: foreign }).persistCurrentSource({
        ...scope,
        emailId: emails[0],
        sourceHash: await sourceHash(emails[0]),
        view: view(words[0]),
      }),
      null
    )
    assert.equal(
      await service.persistCurrentSource({
        ...scope,
        userId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
        emailId: emails[0],
        sourceHash: await sourceHash(emails[0]),
        view: view(words[0]),
      }),
      null
    )
    const denied =
      await sql`SELECT id FROM public.email_message_speaker_view WHERE tenant_id=${tenant}::uuid`.execute(
        foreign
      )
    assert.equal(denied.rows.length, 0)
    stage = 'stale-view-fallback'
    await sql`UPDATE public.email_message SET body_html=${body('freshfalcon')}
      WHERE tenant_id=${tenant}::uuid AND id=${emails[0]}::uuid`.execute(app)
    assert.equal(await matches(emails[0], words[0]), false)
    assert.equal(await matches(emails[0], 'freshfalcon'), false)
    await sql`UPDATE public.email_message SET body_text='fallbackmarker'
      WHERE tenant_id=${tenant}::uuid AND id=${emails[0]}::uuid`.execute(app)
    assert.equal(await matches(emails[0], 'fallbackmarker:C'), true)
    assert.equal(
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM public.email_message_speaker_view
      WHERE tenant_id=${tenant}::uuid AND email_message_id=${emails[0]}::uuid`.execute(app)
      ).rows[0].n,
      1
    )
    const fallbackBefore = await mailSnapshot(),
      fallbackRelated = await relatedSnapshot()
    await sql`SELECT public.email_message_refresh_search_vector_for_message(${tenant}::uuid,${emails[0]}::uuid)`.execute(
      app
    )
    assert.deepEqual(await mailSnapshot(), fallbackBefore)
    assert.deepEqual(await relatedSnapshot(), fallbackRelated)
    stage = 'atomic-reimport-commit'
    const reimport = async (word: string, fail: boolean) =>
      app.transaction().execute(async (tx) => {
        const projected = view(word)
        const result = await sql<{ id: string }>`WITH saved_email AS (
        INSERT INTO public.email_message AS em(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,
          subject,body_html,body_text,from_email_norm,from_name,from_addr,sent_at,direction,message_kind,provider_state,folder_role)
        VALUES(${emails[0]}::uuid,${tenant}::uuid,${user}::uuid,${thread}::uuid,'microsoft',${account}::uuid,'TEST-search-0',
          'TEST subjectmarker',${body(word)},NULL,'ben@reply.invalid','Ben Fiction',
          '{"email":"ben@reply.invalid","name":"frommarker"}'::jsonb,'2026-11-03T08:00:00Z','inbound','received','active','inbox')
        ON CONFLICT(id) DO UPDATE SET body_html=excluded.body_html,body_text=excluded.body_text
        RETURNING em.id,em.tenant_id,em.user_id,em.source_account_id,${emailSpeakerSourceHashSql('em')} AS speaker_source_hash
      ),saved_speaker_view AS (${emailSpeakerViewInsertSql(projected)}),
        saved_speaker_segments AS (${emailSpeakerSegmentsInsertSql(projected)})
      SELECT id FROM saved_speaker_view`.execute(tx)
        assert.equal(result.rows.length, 1)
        if (fail) throw new Error('TEST intentional rollback')
        return result.rows[0].id
      })
    const committedView = await reimport('futureotter', false)
    assert.ok(committedView)
    assert.equal(await matches(emails[0], 'futureotter:C'), true)
    assert.equal(await matches(emails[0], 'fallbackmarker'), false)
    assert.equal(
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM public.email_message_speaker_view
      WHERE tenant_id=${tenant}::uuid AND email_message_id=${emails[0]}::uuid`.execute(app)
      ).rows[0].n,
      2
    )
    const committedRows = await mailSnapshot(),
      committedRelated = await relatedSnapshot()
    const committedDerived = (
      await sql`SELECT to_jsonb(v) AS source FROM public.email_message_speaker_view v
      WHERE v.tenant_id=${tenant}::uuid AND v.email_message_id=${emails[0]}::uuid ORDER BY v.id`.execute(
        app
      )
    ).rows
    stage = 'observed-generation-refresh'
    await sql`UPDATE public.email_message SET search_vector=''::tsvector WHERE tenant_id=${tenant}::uuid AND id=${emails[0]}::uuid`.execute(
      app
    )
    assert.equal(await matches(emails[0], 'futureotter:C'), true)
    await sql`UPDATE public.email_message_speaker_view SET observed_at=clock_timestamp()
      WHERE tenant_id=${tenant}::uuid AND id=${committedView}::uuid`.execute(app)
    assert.equal(await matches(emails[0], 'futureotter:C'), true)
    assert.deepEqual(await mailSnapshot(), committedRows)
    assert.deepEqual(await relatedSnapshot(), committedRelated)
    stage = 'atomic-reimport-rollback'
    const beforeRollbackViews = (
      await sql`SELECT to_jsonb(v) AS source FROM public.email_message_speaker_view v
      WHERE v.tenant_id=${tenant}::uuid AND v.email_message_id=${emails[0]}::uuid ORDER BY v.id`.execute(
        app
      )
    ).rows
    await assert.rejects(reimport('rollbackraven', true), /TEST intentional rollback/)
    assert.equal(await matches(emails[0], 'rollbackraven'), false)
    assert.equal(await matches(emails[0], 'futureotter:C'), true)
    assert.deepEqual(await mailSnapshot(), committedRows)
    assert.deepEqual(await relatedSnapshot(), committedRelated)
    assert.deepEqual(
      (
        await sql`SELECT to_jsonb(v) AS source FROM public.email_message_speaker_view v
      WHERE v.tenant_id=${tenant}::uuid AND v.email_message_id=${emails[0]}::uuid ORDER BY v.id`.execute(
          app
        )
      ).rows,
      beforeRollbackViews
    )
    assert.equal(committedDerived.length, 2)
    console.log(
      JSON.stringify({
        schema_v1: true,
        invoker: true,
        deferred: true,
        html_only_body_words: 5,
        existing_weighted_subject_snippet_sender_attachment_words: true,
        vector_only_source_and_related_rows_unchanged: true,
        stale_view_ignored: true,
        body_html_only_change_invalidates_old_words: true,
        real_owner_refresh_service: true,
        corrupt_latest_does_not_select_older_generation: true,
        body_text_fallback: true,
        old_generation_retained: true,
        actual_atomic_import_cte_commit_searchable: true,
        actual_atomic_import_rollback: true,
        observed_generation_refresh: true,
        rls_and_owner_denials: 3,
      })
    )
  } finally {
    await app.destroy()
    await foreign.destroy()
    await admin.destroy()
  }
}
main().catch((error) => {
  console.error(
    JSON.stringify({
      error: 'email speaker search proof failed',
      stage,
      ...(error instanceof assert.AssertionError
        ? { assertion: error.message }
        : typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)
          ? { sqlstate: error.code }
          : {}),
    })
  )
  process.exitCode = 1
})
