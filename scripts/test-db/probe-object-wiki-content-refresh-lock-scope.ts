// One bounded Schema V1 migration apply/lock probe; not a chat acceptance suite.
// pnpm test-db run --mode schema-v1 --timeout 300 -- pnpm exec tsx scripts/test-db/probe-object-wiki-content-refresh-lock-scope.ts
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

const migrationPath =
  'database/migrations/V20261105180500__object_wiki_content_refresh_lock_scope.sql'
const sourceRefreshMigrationPath =
  'database/migrations/V20261105183500__object_wiki_deferred_source_content_refresh.sql'
const tenant = '11111111-1111-4111-8111-111111111111'
const otherTenant = '22222222-2222-4222-8222-222222222222'
const workspace = '00000000-0000-0000-0000-000000000000'

async function main() {
  const target = assertSafeIntegrationDatabase(process.env)
  assert.equal(new URL(target.url).port, '25432')
  await verifyIntegrationDatabaseIdentity(target, process.env)
  const clients = Array.from(
    { length: 3 },
    () => new pg.Client({ connectionString: target.url, query_timeout: 5_000 })
  )
  const [admin, worker, writer] = clients
  const object = randomUUID(),
    projection = randomUUID(),
    decision = randomUUID()
  const headHash = randomBytes(32),
    unit = randomUUID()
  const sqlState = (code: string) => (e: unknown) =>
    !!e && typeof e === 'object' && 'code' in e && e.code === code
  const epoch = async () =>
    Number(
      (
        await admin.query(
          'SELECT epoch FROM public.object_wiki_admission_epoch WHERE tenant_id=$1',
          [tenant]
        )
      ).rows[0].epoch
    )
  const page = async () =>
    (
      await admin.query(
        'SELECT exposure_state,head_version FROM public.object_projection_head WHERE object_ref_id=$1',
        [object]
      )
    ).rows[0]
  const cert = async (db = admin) =>
    (
      await db.query(
        'SELECT admission_valid,refresh_version FROM public.object_wiki_projection_certification WHERE projection_id=$1',
        [projection]
      )
    ).rows[0]
  const change = () =>
    writer.query(
      'UPDATE public.wissen_epoch_probe_head SET current_unit_id=$1,winning_operation_id=$2,updated_at=clock_timestamp()',
      [randomUUID(), randomUUID()]
    )
  const lockEpoch = () =>
    worker.query(
      'SELECT epoch FROM public.object_wiki_admission_epoch WHERE tenant_id=$1 FOR UPDATE',
      [tenant]
    )
  const lockPage = () =>
    worker.query(
      'SELECT id FROM public.object_projection_head WHERE object_ref_id=$1 FOR UPDATE NOWAIT',
      [object]
    )
  const begin = async (db: pg.Client) => {
    await db.query('BEGIN')
    await db.query("SET LOCAL lock_timeout='2s'")
  }
  const commitPage = async (version: number) =>
    admin.query(
      `SELECT * FROM public.object_projection_commit_head_v1(
    $1::uuid,$2::uuid,$3::uuid,'object_wiki','de',$4::bytea,$5::uuid,$6::uuid,$7::uuid,'1','1',$8::bigint)`,
      [tenant, workspace, object, headHash, projection, randomUUID(), decision, version]
    )
  try {
    for (const db of clients) {
      await db.connect()
      await db.query("SELECT set_config('app.tenant_id',$1,false)", [tenant])
    }
    await admin.query('BEGIN')
    await admin.query(
      `INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_kind,source_hash)
      VALUES($1,$2,'contact',$3,'user_created',$4)`,
      [object, tenant, randomUUID(), randomBytes(32).toString('hex')]
    )
    await admin.query(
      `INSERT INTO public.object_projection (
      id,tenant_id,object_ref_id,projection_type,record_type,language,content_schema,content_json,
      projection_identity_hash,unit_set_hash,coverage_hash,source_set_hash,evidence_set_hash,
      coverage_json,omissions_json,contradictions_json,staleness_json,source_lineage_json,
      selection_revision,label_registry_version,renderer_version,sensitivity,generation_operation_id,
      writer_decision_id,writer_decision_revision)
      VALUES($1,$2,$3,'object_wiki','contact_wiki','de','object-wiki-v1','{}',
        $4,$4,$4,$4,$4,'{}','{}','[]','{}','[]','1','1','1','internal',$5,$6,'1')`,
      [projection, tenant, object, randomBytes(32), randomUUID(), decision]
    )
    assert.equal((await commitPage(0)).rows[0].commit_status, 'committed')
    await admin.query(
      'INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES($1),($2) ON CONFLICT DO NOTHING',
      [tenant, otherTenant]
    )
    await admin.query(
      `INSERT INTO public.object_wiki_projection_certification(
      tenant_id,workspace_key,projection_id,certified_epoch,contract_revision,object_ref_id,
      object_type,object_id,language,last_authorized_user_id,source_object_ref_ids,admission_valid)
      SELECT $1,$2,$3,epoch,'probe',$4,'contact',$5,'de',$6,ARRAY[$4::uuid],true
      FROM public.object_wiki_admission_epoch WHERE tenant_id=$1`,
      [tenant, workspace, projection, object, randomUUID(), randomUUID()]
    )
    // The real functions operate on real projection heads, epochs and certifications. This
    // disposable row supplies only the trigger's OLD/NEW shape, avoiding weakened AU fences
    // or a second materializer just to construct a lock probe. Real trigger DDL is checked below.
    await admin.query(`CREATE TABLE public.wissen_epoch_probe_head(
      tenant_id uuid,workspace_key uuid,subject_object_ref_id uuid,primary_scope_object_ref_id uuid,
      current_unit_id uuid,contradiction_group_id uuid,exposure_state text,
      winning_operation_id uuid,updated_at timestamptz)`)
    await admin.query(
      `INSERT INTO public.wissen_epoch_probe_head VALUES($1,$2,$3,$3,$4,NULL,'active',$5,now())`,
      [tenant, workspace, object, unit, randomUUID()]
    )
    await admin.query('COMMIT')
    const otherEpoch = (
      await admin.query('SELECT epoch FROM public.object_wiki_admission_epoch WHERE tenant_id=$1', [
        otherTenant,
      ])
    ).rows[0].epoch

    // Reproduce the actual pre-fix trigger stack inside this disposable database only.
    const schema = readFileSync('database/schema-v1/schema.sql', 'utf8')
    const oldFunction = schema.match(
      /CREATE FUNCTION public\.object_projection_invalidate_from_atomic_head_v1\(\)[\s\S]*?\$\$;/
    )![0]
    await admin.query(oldFunction.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'))
    await admin.query(`CREATE TRIGGER wissen_epoch_probe AFTER UPDATE ON public.wissen_epoch_probe_head
      FOR EACH ROW EXECUTE FUNCTION public.object_projection_invalidate_from_atomic_head_v1()`)
    await begin(worker)
    await lockEpoch()
    await begin(writer)
    const writerPid = Number((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const blockedWrite = change().then(
      () => null,
      (e) => e
    )
    let waiting = false
    for (let i = 0; i < 50; i++) {
      waiting =
        (
          await admin.query(
            "SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1",
            [writerPid]
          )
        ).rows[0]?.waiting === true
      if (waiting) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(waiting, true, 'old source writer waits on the worker epoch')
    await worker.query('SAVEPOINT page_lock_probe')
    await assert.rejects(lockPage(), sqlState('55P03'))
    await worker.query('ROLLBACK TO SAVEPOINT page_lock_probe')
    assert.equal((await blockedWrite)?.code, '55P03')
    await worker.query('ROLLBACK')
    await writer.query('ROLLBACK')
    console.log('PASS baseline: source locks page then waits epoch; epoch holder cannot lock page')

    await admin.query('BEGIN')
    await admin.query(readFileSync(migrationPath, 'utf8'))
    await admin.query(readFileSync(sourceRefreshMigrationPath, 'utf8'))
    assert.deepEqual(
      (
        await admin.query(`SELECT tgdeferrable,tginitdeferred FROM pg_trigger
          WHERE tgrelid='public.object_ref'::regclass
          AND tgname='object_wiki_object_ref_content_refresh'`)
      ).rows,
      [{ tgdeferrable: true, tginitdeferred: true }]
    )
    await admin.query('DROP TRIGGER wissen_epoch_probe ON public.wissen_epoch_probe_head')
    const triggers = (
      await admin.query(`SELECT tgname,tgdeferrable,tginitdeferred,pg_get_triggerdef(oid) AS ddl
      FROM pg_trigger WHERE tgrelid='public.atomic_unit_head'::regclass
      AND tgname IN ('atomic_unit_projection_lifecycle_v1','object_wiki_atomic_head_refresh_requested') ORDER BY tgname`)
    ).rows
    assert.equal(triggers.length, 2)
    for (const trigger of triggers)
      assert.equal(trigger.tgdeferrable && trigger.tginitdeferred, true)
    const replay = triggers
      .find((t) => t.tgname === 'atomic_unit_projection_lifecycle_v1')
      .ddl.replace('atomic_unit_projection_lifecycle_v1', 'wissen_epoch_probe')
      .replace('ON public.atomic_unit_head', 'ON public.wissen_epoch_probe_head')
    await admin.query(replay)
    const refreshReplay = triggers
      .find((t) => t.tgname === 'object_wiki_atomic_head_refresh_requested')
      .ddl.replace('object_wiki_atomic_head_refresh_requested', 'wissen_refresh_probe')
      .replace('ON public.atomic_unit_head', 'ON public.wissen_epoch_probe_head')
    await admin.query(refreshReplay)
    assert.equal(
      (
        await admin.query(
          "SELECT has_function_privilege('sara_app','public.object_projection_invalidate_from_atomic_head_v1()','EXECUTE') AS allowed"
        )
      ).rows[0].allowed,
      false
    )
    await admin.query('COMMIT')

    const beforeEpoch = await epoch()
    const beforeRefresh = Number((await cert()).refresh_version)
    await begin(worker)
    await lockEpoch()
    await begin(writer)
    await change()
    assert.equal(await epoch(), beforeEpoch, 'source statement has not acquired/bumped epoch early')
    await lockPage() // would fail above; source no longer holds the page ahead of its epoch.
    await worker.query('COMMIT')
    await writer.query('COMMIT')
    assert.equal((await page()).exposure_state, 'stale')
    assert.ok((await epoch()) > beforeEpoch)
    assert.ok(Number((await cert()).refresh_version) > beforeRefresh)
    assert.equal(
      (await cert()).admission_valid,
      true,
      'soft refresh does not deny source admission'
    )
    assert.equal(
      (
        await admin.query('SELECT public.object_wiki_admission_fence_v1($1,$2) AS matches', [
          tenant,
          beforeEpoch,
        ])
      ).rows[0].matches,
      false
    )
    console.log(
      'PASS patched: source statement is unblocked; worker page lock succeeds; source COMMIT invalidates and advances fence'
    )

    // A transaction that never commits must not invalidate a page or advance the worker fence.
    assert.equal(
      (await commitPage(Number((await page()).head_version))).rows[0].commit_status,
      'committed'
    )
    const rollbackEpoch = await epoch(),
      rollbackRefresh = (await cert()).refresh_version
    await begin(writer)
    await change()
    await writer.query('ROLLBACK')
    assert.equal(await epoch(), rollbackEpoch)
    assert.equal((await cert()).refresh_version, rollbackRefresh)
    assert.equal((await page()).exposure_state, 'current')
    // Hard no-AI changes still revoke admission inside the mutating transaction, not only later.
    await begin(writer)
    await writer.query('UPDATE public.object_ref SET no_ai_usage=true WHERE id=$1', [object])
    assert.equal((await cert(writer)).admission_valid, false)
    await writer.query('ROLLBACK')
    assert.equal((await cert()).admission_valid, true)
    await admin.query('SET ROLE sara_app')
    await assert.rejects(
      admin.query('SELECT public.object_wiki_admission_fence_v1($1,1)', [otherTenant]),
      sqlState('42501')
    )
    await admin.query('RESET ROLE')
    assert.equal(
      (
        await admin.query(
          'SELECT epoch FROM public.object_wiki_admission_epoch WHERE tenant_id=$1',
          [otherTenant]
        )
      ).rows[0].epoch,
      otherEpoch
    )
    console.log(
      'PASS rollback, stale worker fence, immediate no-AI revocation, cross-tenant denial and unaffected other tenant'
    )
    // Registering revised source content can precede semantic/provider work in an outer
    // memory entry transaction. It must not hold the epoch across that intervening work.
    const contentEpoch = await epoch()
    const contentRefresh = Number((await cert()).refresh_version)
    await begin(worker)
    await lockEpoch()
    await begin(writer)
    await writer.query(
      'UPDATE public.object_ref SET source_hash=$1,source_version=source_version+1 WHERE id=$2',
      [randomBytes(32).toString('hex'), object]
    )
    assert.equal(await epoch(), contentEpoch, 'source registration does not take the epoch early')
    await worker.query('COMMIT')
    await writer.query('COMMIT')
    assert.ok((await epoch()) > contentEpoch)
    assert.ok(Number((await cert()).refresh_version) > contentRefresh)
    assert.equal((await cert()).admission_valid, true)
    console.log('PASS source-content registration waits for the epoch only at source COMMIT')
    const insertEpoch = await epoch()
    await begin(writer)
    await writer.query(
      `INSERT INTO public.wissen_epoch_probe_head VALUES($1,$2,$3,$3,$4,NULL,'active',$5,now())`,
      [tenant, workspace, object, randomUUID(), randomUUID()]
    )
    assert.equal(await epoch(), insertEpoch, 'initial-head soft refresh is deferred too')
    await writer.query('COMMIT')
    assert.ok((await epoch()) > insertEpoch)
    console.log('PASS initial-head soft refresh advances its fence only at source COMMIT')
  } finally {
    for (const db of clients) {
      await db.query('ROLLBACK').catch(() => undefined)
      await db.end().catch(() => undefined)
    }
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
