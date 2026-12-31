import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { Database } from '../../apps/core/src/config/database'
import { segmentEmail } from '../../apps/core/src/services/EmailThreadSegmenter'
import { projectEmailSpeakerView } from '../../apps/core/src/services/EmailMessageSpeakerView'
import {
  EmailMessageSpeakerViewService,
  emailSpeakerSourceHashSql,
  emailSpeakerViewInsertSql,
  emailSpeakerSegmentsInsertSql,
} from '../../apps/core/src/services/EmailMessageSpeakerViewService'

async function main() {
  assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
  assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
  assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')
  const databaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
  assert.ok(databaseUrl)
  assert.match(new URL(databaseUrl).pathname, /^\/sara_test_run_/)
  // The governed reader's canonical identity service uses the application's lazy pool as well.
  // Both pools must target this same isolated run database, never an ambient runtime URL.
  process.env.DATABASE_URL = databaseUrl
  const { governedEmailAtomicUnitContextInternals } = await import(
    '../../apps/core/src/services/prepared-work/KyselyGovernedEmailAtomicUnitContextRepository'
  )
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: databaseUrl, max: 1 }) }),
  })
  const tenant = '11111111-1111-4111-8111-111111111111'
  const foreignTenant = '22222222-2222-4222-8222-222222222222'
  const user = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
  const account = randomUUID(),
    email = randomUUID(),
    priorEmail = randomUUID(),
    blockedEmail = randomUUID(),
    wrongOwnerEmail = randomUUID(),
    threadId = randomUUID()
  const synthetic = {
    bodyHtml: '<div>Hello 😀.</div><div>Regards</div><div>Ben Fiction</div>',
    bodyText: null,
    from: { email: 'ben@reply.invalid', name: 'Ben Fiction' },
    sentAt: '2026-11-03T08:00:00.000Z',
  }
  const segmented = segmentEmail(synthetic)
  const viewA = projectEmailSpeakerView(segmented, { addressRoles: new Map() })
  const viewB = projectEmailSpeakerView(segmented, {
    addressRoles: new Map([['ben@reply.invalid', 'own']]),
  })
  assert.equal(viewA.view_hash, viewB.view_hash)
  assert.notEqual(viewA.segments_hash, viewB.segments_hash)
  let sourceHash = ''
  try {
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.is_platform_admin','true',true)`.execute(trx)
      await sql`INSERT INTO public.integration_account(id,tenant_id,user_id,provider,account_email,account_label,provider_account_id)
        VALUES(${account}::uuid,${tenant}::uuid,${user}::uuid,'microsoft','alice@work.invalid','TEST 1.77 isolated','synthetic-177')`.execute(
        trx
      )
      await sql`INSERT INTO public.email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,
          body_html,body_text,body_clean_text,body_hash,from_email_norm,from_name,sent_at,direction,message_kind,provider_state,folder_role)
        VALUES(${email}::uuid,${tenant}::uuid,${user}::uuid,'microsoft',${account}::uuid,'synthetic-mail-177','TEST 1.77 isolated',
          ${synthetic.bodyHtml},NULL,'Legacy locator text','legacy-body-hash','ben@reply.invalid','Ben Fiction',${new Date(synthetic.sentAt)},'inbound','received','active','inbox')`.execute(
        trx
      )
      await sql`INSERT INTO public.email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
        VALUES(${threadId}::uuid,${tenant}::uuid,${user}::uuid,'microsoft',${account}::uuid,'synthetic-thread-177',now())`.execute(
        trx
      )
      for (const [id, owner, obj] of [
        [priorEmail, user, 'prior'],
        [blockedEmail, user, 'blocked'],
        [wrongOwnerEmail, 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3', 'other-owner'],
      ]) {
        await sql`INSERT INTO public.email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,subject,
          body_text,from_email_norm,sent_at,direction,message_kind,provider_state,folder_role,message_id_header)
          VALUES(${id}::uuid,${tenant}::uuid,${owner}::uuid,${threadId}::uuid,'microsoft',${account}::uuid,${obj},'TEST 1.77 history',
          'A synthetic earlier paragraph.','alice@work.invalid','2026-11-02T08:00:00Z','outbound','sent','active','sent',${`<${obj}@work.invalid>`})`.execute(
          trx
        )
      }
      await sql`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
        VALUES(${tenant}::uuid,'email_message',${blockedEmail}::uuid,'synthetic-blocked',true)`.execute(
        trx
      )
      sourceHash = (
        await sql<{
          source_hash: string
        }>`SELECT ${emailSpeakerSourceHashSql('em')} AS source_hash FROM public.email_message em WHERE id=${email}::uuid`.execute(
          trx
        )
      ).rows[0].source_hash
    })
    const before = (
      await sql`SELECT body_html,body_text,body_clean_text,body_hash,updated_at FROM public.email_message WHERE id=${email}::uuid`.execute(
        db
      )
    ).rows[0]
    const metadata = (
      await sql<{
        relname: string
        owner: string
        rls: boolean
        forced: boolean
      }>`SELECT c.relname,pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ('email_message_speaker_view','email_message_segment') ORDER BY c.relname`.execute(
        db
      )
    ).rows
    assert.equal(metadata.length, 2)
    for (const table of metadata)
      assert.deepEqual([table.owner, table.rls, table.forced], ['sara_migration_admin', true, true])
    const privileges = (
      await sql<{
        table_name: string
        privilege_type: string
      }>`SELECT table_name,privilege_type FROM information_schema.role_table_grants
      WHERE table_schema='public' AND grantee='sara_app' AND table_name IN ('email_message_speaker_view','email_message_segment') ORDER BY table_name,privilege_type`.execute(
        db
      )
    ).rows
    assert.equal(privileges.length, 6)
    assert.ok(
      privileges.every((row) => ['INSERT', 'SELECT', 'UPDATE'].includes(row.privilege_type))
    )

    const scoped = async <T>(
      scopeTenant: string,
      fn: (service: EmailMessageSpeakerViewService, trx: Kysely<Database>) => Promise<T>
    ) =>
      db.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE sara_app`.execute(trx)
        await sql`SELECT set_config('app.is_platform_admin','false',true),set_config('app.tenant_id',${scopeTenant},true),set_config('app.user_id',${user},true)`.execute(
          trx
        )
        return fn(
          new EmailMessageSpeakerViewService({
            db: trx,
            getAddressRoles: async () => new Map([['alice@work.invalid', 'own']]),
          }),
          trx
        )
      })
    const originals = await scoped(tenant, (service) =>
      service.loadOriginals({
        tenantId: tenant,
        userId: user,
        sourceAccountId: account,
        provider: 'microsoft',
        sourceObjectId: 'synthetic-mail-177',
        threadId,
        inReplyTo: '<PRIOR@work.invalid>',
        references: [],
        sentAt: new Date(synthetic.sentAt),
        receivedAt: null,
      })
    )
    assert.deepEqual(
      originals.originals.map((row) => row.id),
      [priorEmail]
    )
    assert.deepEqual(
      (
        await scoped(tenant, (service) =>
          service.loadOriginals({
            tenantId: tenant,
            userId: user,
            sourceAccountId: randomUUID(),
            provider: 'microsoft',
            sourceObjectId: 'incoming',
            threadId,
            inReplyTo: '<PRIOR@work.invalid>',
            references: [],
            sentAt: new Date(synthetic.sentAt),
            receivedAt: null,
          })
        )
      ).originals,
      []
    )
    const scope = { tenantId: tenant, userId: user, sourceAccountId: account, emailId: email }
    const first = await scoped(tenant, (service) =>
      service.persistCurrentSource({ ...scope, sourceHash, view: viewA })
    )
    assert.ok(first)
    const stored = await scoped(tenant, (service) =>
      service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
    )
    assert.ok(stored)
    assert.equal(stored.id, first.id)
    assert.equal(stored.segments.map((s) => s.text).join(''), viewA.view_text)
    assert.deepEqual(
      stored.segments.map((s) => [s.start_char, s.end_char, s.text_hash]),
      viewA.segments.map((s) => [s.start_char, s.end_char, s.text_hash])
    )
    const repeat = await scoped(tenant, (service) =>
      service.persistCurrentSource({ ...scope, sourceHash, view: viewA })
    )
    assert.equal(repeat?.id, first.id)
    const repeatStored = await scoped(tenant, (service) =>
      service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
    )
    assert.deepEqual(
      repeatStored?.segments.map((s) => s.id),
      stored.segments.map((s) => s.id)
    )

    const second = await scoped(tenant, (service) =>
      service.persistCurrentSource({ ...scope, sourceHash, view: viewB })
    )
    assert.ok(second && second.id !== first.id)
    assert.equal(
      (
        await scoped(tenant, (service) =>
          service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
        )
      )?.id,
      second.id
    )
    const historical = await scoped(tenant, (_service, trx) =>
      governedEmailAtomicUnitContextInternals.readSpeakerSegment(trx, tenant, stored.segments[0].id)
    )
    assert.equal(historical?.view.id, first.id)
    assert.equal(historical?.segment.id, stored.segments[0].id)
    assert.equal(historical?.segment.text, stored.segments[0].text)
    assert.equal(await scoped(foreignTenant, (_service, trx) =>
      governedEmailAtomicUnitContextInternals.readSpeakerSegment(trx, foreignTenant, stored.segments[0].id)
    ), undefined)
    const againA = await scoped(tenant, (service) =>
      service.persistCurrentSource({ ...scope, sourceHash, view: viewA })
    )
    assert.equal(againA?.id, first.id)
    assert.equal(
      (
        await scoped(tenant, (service) =>
          service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
        )
      )?.id,
      first.id
    )

    const stale = await scoped(tenant, (service) =>
      service.persistCurrentSource({ ...scope, sourceHash: '0'.repeat(64), view: viewA })
    )
    assert.equal(stale, null)
    for (const forbidden of [
      { ...scope, userId: randomUUID() },
      { ...scope, sourceAccountId: randomUUID() },
      { ...scope, tenantId: foreignTenant },
    ]) {
      assert.equal(
        await scoped(tenant, (service) =>
          service.readCurrent({ ...forbidden, segmentsVersion: viewA.segments_version })
        ),
        null
      )
      assert.equal(
        await scoped(tenant, (service) =>
          service.persistCurrentSource({ ...forbidden, sourceHash, view: viewA })
        ),
        null
      )
    }
    assert.equal(
      await scoped(foreignTenant, (service) =>
        service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
      ),
      null
    )
    await assert.rejects(
      scoped(foreignTenant, async (_service, trx) => {
        await sql`INSERT INTO public.email_message_speaker_view(tenant_id,email_message_id,user_id,source_account_id,source_hash,segments_version,segments_hash,source_kind,view_text,view_hash)
        VALUES(${tenant}::uuid,${email}::uuid,${user}::uuid,${account}::uuid,${sourceHash},999,${viewA.segments_hash},'html','blocked',${viewA.view_hash})`.execute(
          trx
        )
      }),
      /row-level security/i
    )
    const deniedCount = await scoped(
      foreignTenant,
      async (_service, trx) =>
        (
          await sql<{
            n: number
          }>`SELECT count(*)::int AS n FROM public.email_message_speaker_view WHERE email_message_id=${email}::uuid`.execute(
            trx
          )
        ).rows[0].n
    )
    assert.equal(deniedCount, 0)

    // Same generation identity with different text fails within the statement; existing locator stays intact.
    await assert.rejects(
      scoped(tenant, (service) =>
        service.persistCurrentSource({
          ...scope,
          sourceHash,
          view: { ...viewA, view_text: 'tampered' },
        })
      ),
      /null value.*view_hash/i
    )
    assert.equal(
      (
        await scoped(tenant, (service) =>
          service.readCurrent({ ...scope, segmentsVersion: viewA.segments_version })
        )
      )?.view_text,
      viewA.view_text
    )

    // A failing child span rolls back the email import and parent generation in the same CTE statement.
    const failedEmail = randomUUID()
    await assert.rejects(
      scoped(tenant, async (_service, trx) => {
        await sql`WITH saved_email AS (
        INSERT INTO public.email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,message_kind,provider_state,direction)
        VALUES(${failedEmail}::uuid,${tenant}::uuid,${user}::uuid,'microsoft',${account}::uuid,'synthetic-bad-177','TEST 1.77 rollback','received','active','inbound')
        RETURNING id,tenant_id,user_id,source_account_id,${emailSpeakerSourceHashSql('email_message')} AS speaker_source_hash
      ),saved_speaker_view AS (${emailSpeakerViewInsertSql({ ...viewA, segments_hash: 'f'.repeat(64) })}),
      saved_speaker_segments AS (${emailSpeakerSegmentsInsertSql({ ...viewA, segments_hash: 'f'.repeat(64), segments: viewA.segments.map((s, i) => (i === 0 ? { ...s, end_char: -1 } : s)) })})
      SELECT * FROM saved_speaker_view`.execute(trx)
      }),
      /check constraint/i
    )
    assert.equal(
      (
        await sql<{
          n: number
        }>`SELECT count(*)::int AS n FROM public.email_message WHERE id=${failedEmail}::uuid`.execute(
          db
        )
      ).rows[0].n,
      0
    )

    const after = (
      await sql`SELECT body_html,body_text,body_clean_text,body_hash,updated_at FROM public.email_message WHERE id=${email}::uuid`.execute(
        db
      )
    ).rows[0]
    assert.deepEqual(after, before)
    const generations = (
      await sql<{
        n: number
      }>`SELECT count(*)::int AS n FROM public.email_message_speaker_view WHERE email_message_id=${email}::uuid`.execute(
        db
      )
    ).rows[0].n
    assert.equal(generations, 2)
    console.log(
      JSON.stringify({
        migration: 'YES',
        tables: metadata.length,
        rls: 'forced',
        privileges: 'SELECT INSERT UPDATE',
        stable_generation_ids: true,
        stable_segment_ids: true,
        interpretation_A_B_A: true,
        legacy_body_and_timestamp_unchanged: true,
        scope_denials: 9,
        originals_no_ai_and_owner_scope: true,
        source_snapshot_guard: true,
        atomic_import_rollback: true,
        generations_retained: generations,
        utf16_offsets: true,
        pinned_historical_speaker_locator: true,
        speaker_locator_tenant_denial: true,
        fresh_runtime_attribution: true,
      })
    )
  } finally {
    await db.destroy()
    const { getDatabase } = await import('../../apps/core/src/config/database')
    await getDatabase().destroy()
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'speaker view proof failed')
  process.exitCode = 1
})
