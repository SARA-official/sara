/** Isolated Schema V1 proof for platform-v2 category indexes (V20261220010000).
 * Run only through the governed disposable test-db lifecycle:
 *   pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/prove-platform-v2-category-indexes.ts
 * No live/Demo target, no Demo DDL or writes. Fixtures are synthetic and rolled back.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'

const INDEXES = {
  step: 'idx_agent_session_step_task_create_receipt_v1',
  email: 'idx_email_thread_subject_lookup_v1',
} as const
// Removed before commit: current SystemCService query casts started_at to timestamptz
// (STABLE), so an index on the text expression is unusable. We still create this probe
// index inside the rolled-back fixture transaction to record the negative plan evidence.
const TODAY_PROBE = 'idx_today_system_c_run_model_started_text_v1'

type AnyRecord = Record<string, any>

function digest(value: string): string {
  return createHash('md5').update(value).digest('hex')
}

function rowSignature(rows: AnyRecord[]): string {
  return digest(rows.map((row) => JSON.stringify(row)).sort().join('\n'))
}

function flattenPlan(node: AnyRecord, acc: AnyRecord[] = []): AnyRecord[] {
  acc.push(node)
  for (const child of node.Plans ?? []) flattenPlan(child, acc)
  return acc
}

function parseExplain(result: pg.QueryResult): AnyRecord {
  const raw = result.rows[0]?.['QUERY PLAN']
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  assert.ok(parsed, 'EXPLAIN returned no plan')
  return Array.isArray(parsed) ? parsed[0] : parsed
}

function summarizePlan(result: pg.QueryResult): AnyRecord {
  const document = parseExplain(result)
  const root = document.Plan
  const nodes = flattenPlan(root)
  const rootBuffers = (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0)
  return {
    planning_ms: document['Planning Time'],
    execution_ms: document['Execution Time'],
    root_node: root['Node Type'],
    root_plan_rows: root['Plan Rows'],
    root_total_cost: root['Total Cost'],
    root_actual_rows: root['Actual Rows'],
    root_actual_loops: root['Actual Loops'],
    root_shared_hit: root['Shared Hit Blocks'] ?? 0,
    root_shared_read: root['Shared Read Blocks'] ?? 0,
    root_buffers: rootBuffers,
    indexes: [...new Set(nodes.map((node) => node['Index Name']).filter(Boolean))],
    nodes: nodes.map((node) => ({
      node: node['Node Type'],
      index: node['Index Name'] ?? null,
      relation: node['Relation Name'] ?? null,
      actual_rows: node['Actual Rows'],
      actual_loops: node['Actual Loops'],
      shared_hit: node['Shared Hit Blocks'] ?? 0,
      shared_read: node['Shared Read Blocks'] ?? 0,
      index_cond: node['Index Cond'] ?? null,
      filter: node['Filter'] ?? null,
    })),
  }
}

function summarizeRows(rows: AnyRecord[]): AnyRecord {
  return {
    count: rows.length,
    signature: rowSignature(rows),
    sample: rows.slice(0, 3),
  }
}

async function main(): Promise<void> {
  const target = await resolveProofTarget()
  assert.equal(target.disposable, true, 'this proof requires a disposable test database')
  const client = new pg.Client({ connectionString: target.url, application_name: 'platform-v2-index-proof' })
  await client.connect()
  const evidence: AnyRecord = {
    check: 'platform-v2-category-indexes',
    database_name: target.databaseName,
    migration: 'V20261220010000__platform_v2_category_indexes_v1.sql',
    indexes: INDEXES,
  }
  try {
    // Catalog: the migration must have created valid indexes without touching RLS.
    const catalog = await client.query(
      `SELECT i.relname AS index_name,
              idx.indisvalid,
              idx.indisready,
              pg_get_indexdef(i.oid) AS index_def,
              pg_relation_size(i.oid) AS index_bytes
         FROM pg_index idx
         JOIN pg_class i ON i.oid = idx.indexrelid
        WHERE i.relname = ANY($1::text[])
        ORDER BY i.relname`,
      [Object.values(INDEXES)]
    )
    assert.equal(catalog.rowCount, 2, 'expected exactly the two kept indexes from the migration')
    for (const row of catalog.rows) {
      assert.equal(row.indisvalid, true, `${row.index_name} is invalid`)
      assert.equal(row.indisready, true, `${row.index_name} is not ready`)
    }
    evidence.catalog = catalog.rows
    const rls = await client.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relname IN ('agent_session_step', 'email_thread', 'today_system_c_run')
        ORDER BY relname`
    )
    for (const row of rls.rows) {
      assert.equal(row.relrowsecurity, true, `${row.relname} RLS disabled`)
      assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS not forced`)
    }
    evidence.rls = rls.rows
    const todayAbsent = await client.query(
      `SELECT to_regclass('public.${TODAY_PROBE}') AS today_probe`
    )
    assert.equal(todayAbsent.rows[0].today_probe, null, 'removed Today index must not exist after migration')
    evidence.removed_candidates = {
      today_system_c_run_model_started_text: {
        index: TODAY_PROBE,
        reason:
          'Current app query compares (run->>\'started_at\')::timestamptz (STABLE cast); an index on run->>\'started_at\' text cannot serve it. Only a future Lead/Chat canonical-text query rewrite could use it; removed from this migration.',
      },
    }

    await client.query('BEGIN')
    try {
      // Isolated test-db Flyway runs as non-superuser, so S13/S15 skip their LEAKPROOF
      // ALTERs; the Demo/shared database has these ten flags applied by supabase_admin.
      // Mirror that documented state inside this rolled-back transaction before planning.
      const superuserRow = (
        await client.query(
          `SELECT current_user AS role, rolsuper AS superuser
             FROM pg_catalog.pg_roles WHERE rolname = current_user`
        )
      ).rows[0]
      evidence.rls_helper_note =
        'Demo has the S13/S15 LEAKPROOF flags applied by supabase_admin; fresh isolated Flyway replay skips them because it is not superuser. This proof transaction mirrors the ten flags and rolls them back.'
      evidence.leakproof_mirror_before = (
        await client.query(
          `SELECT p.proname, p.proleakproof
             FROM pg_catalog.pg_proc p
            WHERE p.oid IN (
              'pg_catalog.lower(text)'::regprocedure,
              'pg_catalog.btrim(text,text)'::regprocedure,
              'pg_catalog.enum_eq(anyenum,anyenum)'::regprocedure,
              'pg_catalog.jsonb_object_field_text(jsonb,text)'::regprocedure,
              'pg_catalog.ts_match_vq(tsvector,tsquery)'::regprocedure,
              'pg_catalog.jsonb_contains(jsonb,jsonb)'::regprocedure,
              'pg_catalog.textlike(text,text)'::regprocedure,
              'pg_catalog.arraycontains(anyarray,anyarray)'::regprocedure,
              'public.app_current_tenant_id()'::regprocedure,
              'public.app_is_platform_admin()'::regprocedure)
            ORDER BY p.proname`
        )
      ).rows
      if (superuserRow?.superuser) {
        await client.query(
          `ALTER FUNCTION pg_catalog.lower(text) LEAKPROOF;
           ALTER FUNCTION pg_catalog.btrim(text, text) LEAKPROOF;
           ALTER FUNCTION pg_catalog.enum_eq(anyenum, anyenum) LEAKPROOF;
           ALTER FUNCTION pg_catalog.jsonb_object_field_text(jsonb, text) LEAKPROOF;
           ALTER FUNCTION pg_catalog.ts_match_vq(tsvector, tsquery) LEAKPROOF;
           ALTER FUNCTION pg_catalog.jsonb_contains(jsonb, jsonb) LEAKPROOF;
           ALTER FUNCTION pg_catalog.textlike(text, text) LEAKPROOF;
           ALTER FUNCTION pg_catalog.arraycontains(anyarray, anyarray) LEAKPROOF;
           ALTER FUNCTION public.app_current_tenant_id() LEAKPROOF;
           ALTER FUNCTION public.app_is_platform_admin() LEAKPROOF;`
        )
      }
      evidence.leakproof_mirror = {
        proof_role: superuserRow?.role,
        proof_role_superuser: superuserRow?.superuser,
        applied: Boolean(superuserRow?.superuser),
        after: (
          await client.query(
            `SELECT p.proname, p.proleakproof
               FROM pg_catalog.pg_proc p
              WHERE p.oid IN (
                'pg_catalog.lower(text)'::regprocedure,
                'pg_catalog.btrim(text,text)'::regprocedure,
                'pg_catalog.enum_eq(anyenum,anyenum)'::regprocedure,
                'pg_catalog.jsonb_object_field_text(jsonb,text)'::regprocedure,
                'pg_catalog.ts_match_vq(tsvector,tsquery)'::regprocedure,
                'pg_catalog.jsonb_contains(jsonb,jsonb)'::regprocedure,
                'pg_catalog.textlike(text,text)'::regprocedure,
                'pg_catalog.arraycontains(anyarray,anyarray)'::regprocedure,
                'public.app_current_tenant_id()'::regprocedure,
                'public.app_is_platform_admin()'::regprocedure)
              ORDER BY p.proname`
          )
        ).rows,
      }

      const tenantA = randomUUID()
      const tenantB = randomUUID()
      const userA = randomUUID()
      const strangerA = randomUUID()
      const userA2 = randomUUID()
      const userB = randomUUID()
      await client.query('INSERT INTO public.tenant(id,name) VALUES($1,$2),($3,$4)', [
        tenantA, `platform-v2-${tenantA.slice(0, 8)}`,
        tenantB, `platform-v2-${tenantB.slice(0, 8)}`,
      ])
      for (const user of [userA, strangerA, userA2, userB]) {
        await client.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [
          user,
          `${user}@example.test`,
        ])
      }

      // ---------- email_thread fixtures ----------
      const accountA = randomUUID()
      const accountA2 = randomUUID()
      const accountB = randomUUID()
      for (const [id, tenantId, userId] of [
        [accountA, tenantA, userA],
        [accountA2, tenantA, userA2],
        [accountB, tenantB, userB],
      ]) {
        await client.query(
          `INSERT INTO public.integration_account(id,tenant_id,user_id,provider,account_label,provider_account_id,status)
           VALUES($1::uuid,$2::uuid,$3::uuid,'imap','synthetic proof',$1::text,'active')`,
          [id, tenantId, userId]
        )
      }
      const targetSubject = `Re: proof subject ${tenantA.slice(0, 8)}`
      const anchor = new Date('2026-12-19T12:00:00.000Z')
      const windowFrom = new Date(anchor.getTime() - 14 * 24 * 60 * 60 * 1000)
      const windowTo = new Date(anchor.getTime() + 14 * 24 * 60 * 60 * 1000)
      await client.query(
        `INSERT INTO public.email_thread(
           id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
           subject_canonical, subject_norm, last_message_at, first_message_at, created_at, deleted_at)
         SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'imap', $3::uuid, 'email-proof-filler-' || n,
                'filler subject ' || n, 'filler subject ' || n,
                timestamptz '2026-12-19 12:00:00+00' + (n || ' seconds')::interval,
                timestamptz '2026-12-01 00:00:00+00' + (n || ' seconds')::interval,
                timestamptz '2026-12-01 00:00:00+00' + (n || ' seconds')::interval,
                NULL
           FROM generate_series(1, 20000) n`,
        [tenantA, userA, accountA]
      )
      const matchNewest = randomUUID()
      const matchOlder = randomUUID()
      const matchTooOld = randomUUID()
      const matchDeleted = randomUUID()
      const matchOtherAccount = randomUUID()
      const matchOtherUser = randomUUID()
      const matchForeignTenant = randomUUID()
      const insertThread = async (
        id: string,
        tenantId: string,
        userId: string,
        accountId: string,
        subject: string,
        last: string,
        first: string,
        deleted: boolean
      ) => {
        await client.query(
          `INSERT INTO public.email_thread(
             id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
             subject_canonical, subject_norm, last_message_at, first_message_at, created_at, deleted_at)
           VALUES($1::uuid,$2::uuid,$3::uuid,'imap',$4::uuid,$1::text,$5,$5,$6::timestamptz,$7::timestamptz,
                  timestamptz '2026-12-01 00:00:00+00', CASE WHEN $8::boolean THEN now() ELSE NULL END)`,
          [id, tenantId, userId, accountId, subject, last, first, deleted]
        )
      }
      await insertThread(matchNewest, tenantA, userA, accountA, targetSubject, '2026-12-18T12:00:00Z', '2026-12-17T12:00:00Z', false)
      await insertThread(matchOlder, tenantA, userA, accountA, targetSubject, '2026-12-10T12:00:00Z', '2026-12-09T12:00:00Z', false)
      await insertThread(matchTooOld, tenantA, userA, accountA, targetSubject, '2026-11-01T12:00:00Z', '2026-10-30T12:00:00Z', false)
      await insertThread(matchDeleted, tenantA, userA, accountA, targetSubject, '2026-12-19T11:00:00Z', '2026-12-17T12:00:00Z', true)
      await insertThread(matchOtherAccount, tenantA, userA, accountA2, targetSubject, '2026-12-19T11:30:00Z', '2026-12-17T12:00:00Z', false)
      await insertThread(matchOtherUser, tenantA, userA2, accountA, targetSubject, '2026-12-19T11:45:00Z', '2026-12-17T12:00:00Z', false)
      await insertThread(matchForeignTenant, tenantB, userB, accountB, targetSubject, '2026-12-19T11:50:00Z', '2026-12-17T12:00:00Z', false)

      // ---------- agent_session_step fixtures ----------
      const agentA = randomUUID()
      const agentB = randomUUID()
      const insertAgent = async (id: string, tenantId: string, suffix: string) => {
        const now = new Date()
        await client.query(
          `INSERT INTO public.agent(
             id, tenant_id, name, display_name, agent_key, role, capabilities, active_projects,
             status, created_by, created_at, updated_at)
           VALUES($1::uuid,$2::uuid,$3,$3,$4,'project','{}'::jsonb,'[]'::jsonb,'active','system',$5,$5)`,
          [id, tenantId, `proof agent ${suffix}`, `proof-agent-${suffix}`, now]
        )
      }
      await insertAgent(agentA, tenantA, 'a')
      await insertAgent(agentB, tenantB, 'b')

      type ThreadFixture = {
        thread: string
        owner: string
        tenant: string
        agent: string
        message: string
        turn: string
        session: string
        run: string
      }
      const makeThread = async (
        thread: string,
        owner: string,
        tenantId: string,
        agent: string,
        requestedBy: string,
        sourceType = 'chat_thread',
        sessionId = randomUUID(),
        turnId = randomUUID(),
        runId = randomUUID(),
        messageId = randomUUID()
      ): Promise<ThreadFixture> => {
        await client.query(
          `INSERT INTO public.chat_threads(id, tenant_id, owner_user_id, title, visibility)
           VALUES($1::uuid,$2::uuid,$3::uuid,'proof thread','private')`,
          [thread, tenantId, owner]
        )
        await client.query(
          `INSERT INTO public.chat_messages(id, thread_id, role, content)
           VALUES($1::uuid,$2::uuid,'user','proof message')`,
          [messageId, thread]
        )
        await client.query(
          `INSERT INTO public.agent_session(id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
           VALUES($1::uuid,$2::uuid,'chat',$3,$4::uuid,$5::uuid)`,
          [sessionId, tenantId, sourceType, thread, agent]
        )
        await client.query(
          `INSERT INTO public.chat_turn(id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id, agent_session_id)
           VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid)`,
          [turnId, tenantId, thread, messageId, requestedBy, agent, sessionId]
        )
        await client.query(
          `INSERT INTO public.agent_session_run(id, session_id, tenant_id, chat_turn_id)
           VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid)`,
          [runId, sessionId, tenantId, turnId]
        )
        return { thread, owner, tenant: tenantId, agent, message: messageId, turn: turnId, session: sessionId, run: runId }
      }

      const labelRun = async (fixture: ThreadFixture, label: string) => {
        await client.query(
          `UPDATE public.agent_session_run SET tool_scope_snapshot_json = $2::jsonb WHERE id = $1::uuid`,
          [fixture.run, JSON.stringify({ fixture: label })]
        )
      }
      const threadA = randomUUID()
      const fixtureA = await makeThread(threadA, userA, tenantA, agentA, userA)
      await labelRun(fixtureA, 'ownerA')
      const threadStranger = randomUUID()
      const fixtureStranger = await makeThread(threadStranger, strangerA, tenantA, agentA, strangerA)
      await labelRun(fixtureStranger, 'strangerA')
      const threadBadSource = randomUUID()
      const fixtureBadSource = await makeThread(
        threadBadSource, userA, tenantA, agentA, userA, 'task'
      )
      await labelRun(fixtureBadSource, 'badSource')
      const threadB = randomUUID()
      const fixtureB = await makeThread(threadB, userB, tenantB, agentB, userB)
      await labelRun(fixtureB, 'tenantB')

      const taskId = randomUUID()
      const likePattern = `%${taskId}%`
      const insertStep = async (
        fixture: ThreadFixture,
        id: string,
        toolCallId: string,
        toolKey: string,
        status: string,
        resultStatus: string,
        result: AnyRecord,
        stepIndex = 1
      ) => {
        await client.query(
          `INSERT INTO public.agent_session_step(
             id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
             input_json, normalized_input_json, result_json, result_status, status, latency_ms, created_at)
           VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,'native','{}'::jsonb,'{}'::jsonb,
                  $8::jsonb,$9,$10,0,now())`,
          [id, fixture.session, fixture.run, fixture.tenant, stepIndex, toolCallId, toolKey, JSON.stringify(result), resultStatus, status]
        )
      }
      const receipt = (id: string, padding = 0) => ({
        tool_result: {
          task: { id },
          task_create_postconditions: { created: true },
          padding: 'x'.repeat(padding),
        },
      })
      // 60k non-candidate steps make the baseline scan comparable to the measured Demo table.
      await client.query(
        `INSERT INTO public.agent_session_step(
           id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
           input_json, normalized_input_json, result_json, result_status, status, latency_ms, created_at)
         SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, n, 'proof-filler-' || n,
                'other_tool_' || (n % 7), 'native', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
                'success', 'completed', 0, now()
           FROM generate_series(1, 60000) n`,
        [fixtureA.session, fixtureA.run, fixtureA.tenant]
      )
      // ~100 task_create completed/success candidates without the target task id.
      await client.query(
        `INSERT INTO public.agent_session_step(
           id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
           input_json, normalized_input_json, result_json, result_status, status, latency_ms, created_at)
         SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, 1000 + n, 'proof-receipt-' || n,
                'task_create', 'native', '{}'::jsonb, '{}'::jsonb,
                jsonb_build_object('tool_result', jsonb_build_object(
                  'task', jsonb_build_object('id', 'other-' || n),
                  'task_create_postconditions', jsonb_build_object('created', true),
                  'padding', repeat('y', 2000))),
                'success', 'completed', 0, now()
           FROM generate_series(1, 100) n`,
        [fixtureA.session, fixtureA.run, fixtureA.tenant]
      )
      const stepTarget = randomUUID()
      await insertStep(fixtureA, stepTarget, 'proof-target-a', 'task_create', 'completed', 'success', receipt(taskId, 2000), 2001)
      const stepStranger = randomUUID()
      await insertStep(fixtureStranger, stepStranger, 'proof-target-stranger', 'task_create', 'completed', 'success', receipt(taskId, 2000), 2002)
      const stepBadSource = randomUUID()
      await insertStep(fixtureBadSource, stepBadSource, 'proof-target-badsource', 'task_create', 'completed', 'success', receipt(taskId, 2000), 2003)
      const stepForeign = randomUUID()
      await insertStep(fixtureB, stepForeign, 'proof-target-b', 'task_create', 'completed', 'success', receipt(taskId, 2000), 2004)
      const stepFailed = randomUUID()
      await insertStep(fixtureA, stepFailed, 'proof-target-failed', 'task_create', 'failed', 'success', receipt(taskId, 2000), 2005)
      const stepError = randomUUID()
      await insertStep(fixtureA, stepError, 'proof-target-error', 'task_create', 'completed', 'error', receipt(taskId, 2000), 2006)

      // ---------- today_system_c_run fixtures ----------
      const makeTodayRows = async (tenantId: string, userId: string, count: number, everyN: number, label: string) => {
        await client.query(
          `INSERT INTO public.today_system_c_run(id, tenant_id, user_id, input_hash, input_snapshot, run, created_at)
           SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3, '{}'::jsonb,
                  jsonb_build_object(
                    'started_at', to_char(
                      (timestamptz '2026-12-16 00:00:00+00' + (n * 75) * interval '1 second') AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'model_requested', CASE WHEN n % $4 = 0 THEN 'true' ELSE 'false' END,
                    'state', CASE WHEN n % 3 = 0 THEN 'ok' ELSE 'unchanged' END,
                    'tokens', jsonb_build_object('total', CASE WHEN n % 5 = 0 THEN 100 ELSE 0 END)),
                  timestamptz '2026-12-16 00:00:00+00' + (n * 75) * interval '1 second'
             FROM generate_series(1, $5::int) n`,
          [tenantId, userId, `proof-${label}`, everyN, count]
        )
      }
      await makeTodayRows(tenantA, userA, 7000, 14, 'today-a')
      await makeTodayRows(tenantB, userB, 100, 2, 'today-b')
      await makeTodayRows(tenantA, userA2, 50, 2, 'today-a2')

      // Probe-only index for the removed Today candidate; created and dropped inside this
      // rolled-back transaction so the migrated database stays exactly as the migration defines.
      await client.query(
        `CREATE INDEX ${TODAY_PROBE}
           ON public.today_system_c_run (tenant_id, user_id, ((run ->> 'started_at')) DESC)
           WHERE (run ->> 'model_requested') = 'true'`
      )
      await client.query(
        `ANALYZE public.email_thread; ANALYZE public.agent_session_step;
         ANALYZE public.agent_session_run; ANALYZE public.agent_session;
         ANALYZE public.chat_threads; ANALYZE public.chat_turn;
         ANALYZE public.today_system_c_run`
      )
      const sizes = await client.query(
        `SELECT c.relname AS index_name, pg_relation_size(c.oid) AS index_bytes
           FROM pg_class c WHERE c.relname = ANY($1::text[]) ORDER BY c.relname`,
        [Object.values(INDEXES)]
      )
      evidence.index_sizes_bytes = Object.fromEntries(sizes.rows.map((row) => [row.index_name, Number(row.index_bytes)]))
      evidence.index_sizes_with_fixture_bytes = evidence.index_sizes_bytes

      const emailSql = (
        `SELECT id
           FROM public.email_thread
          WHERE tenant_id = $1::uuid
            AND user_id = $2::uuid
            AND source_account_id = $3::uuid
            AND source_provider = $4
            AND deleted_at IS NULL
            AND subject_canonical = $5
            AND COALESCE(last_message_at, created_at) >= $6::timestamptz
            AND COALESCE(first_message_at, created_at) <= $7::timestamptz
          ORDER BY last_message_at DESC
          LIMIT 1`
      )
      const emailAllSql = emailSql.replace('ORDER BY last_message_at DESC\n          LIMIT 1', 'ORDER BY last_message_at DESC, id')
      const emailParams = [tenantA, userA, accountA, 'imap', targetSubject, windowFrom.toISOString(), windowTo.toISOString()]

      const stepSql = `
        WITH owned_threads AS MATERIALIZED (
          SELECT id, tenant_id, owner_user_id
            FROM public.chat_threads
           WHERE tenant_id = $1::uuid AND owner_user_id = $2::uuid
        ),
        receipt_steps AS MATERIALIZED (
          SELECT step.run_id, step.session_id, step.tenant_id, step.result_json
            FROM public.agent_session_step AS step
           WHERE step.tenant_id = $1::uuid
             AND step.tool_key = 'task_create'
             AND step.status = 'completed'
             AND step.result_status = 'success'
             AND EXISTS (SELECT 1 FROM owned_threads)
             AND step.result_json::text LIKE $3
        )
        SELECT step.result_json, run.tool_scope_snapshot_json
          FROM receipt_steps AS step
          INNER JOIN public.agent_session_run AS run
            ON run.id = step.run_id AND run.tenant_id = step.tenant_id AND run.session_id = step.session_id
          INNER JOIN public.agent_session AS session
            ON session.id = run.session_id AND session.tenant_id = run.tenant_id
          INNER JOIN public.chat_turn AS turn
            ON turn.id = run.chat_turn_id AND turn.tenant_id = run.tenant_id AND turn.agent_session_id = run.session_id
          INNER JOIN owned_threads AS thread
            ON thread.id = turn.thread_id AND thread.tenant_id = turn.tenant_id
         WHERE session.source_entity_type = 'chat_thread'
           AND session.source_entity_id = thread.id
           AND turn.requested_by_user_id = $2::uuid
      `
      const stepParams = [tenantA, userA, likePattern]

      const todayCurrentSql = `
        SELECT count(*) FILTER (WHERE run->>'state'='ok' OR (run#>>'{tokens,total}')::bigint>0)::text AS n,
               max(run->>'started_at') AS started_at,
               sum((run#>>'{tokens,total}')::bigint) FILTER (WHERE (run#>>'{tokens,total}')::bigint>0)::text AS token_sum,
               count(*) FILTER (WHERE (run#>>'{tokens,total}')::bigint>0)::text AS token_runs
          FROM public.today_system_c_run
         WHERE tenant_id = $1::uuid AND user_id = $2::uuid
           AND (run->>'started_at')::timestamptz >= $3::timestamptz
           AND (run->>'started_at')::timestamptz < $4::timestamptz
           AND run->>'model_requested' = 'true'
      `
      const todayTextSql = `
        SELECT count(*) FILTER (WHERE run->>'state'='ok' OR (run#>>'{tokens,total}')::bigint>0)::text AS n,
               max(run->>'started_at') AS started_at,
               sum((run#>>'{tokens,total}')::bigint) FILTER (WHERE (run#>>'{tokens,total}')::bigint>0)::text AS token_sum,
               count(*) FILTER (WHERE (run#>>'{tokens,total}')::bigint>0)::text AS token_runs
          FROM public.today_system_c_run
         WHERE tenant_id = $1::uuid AND user_id = $2::uuid
           AND run->>'started_at' >= $3::text
           AND run->>'started_at' < $4::text
           AND run->>'model_requested' = 'true'
      `
      const todayFrom = new Date('2026-12-19T00:00:00.000Z')
      const todayTo = new Date('2026-12-20T00:00:00.000Z')
      const todayCurrentParams = [tenantA, userA, todayFrom.toISOString(), todayTo.toISOString()]
      const todayTextParams = [tenantA, userA, todayFrom.toISOString(), todayTo.toISOString()]

      async function asApp<T>(tenantId: string, userId: string, fn: () => Promise<T>): Promise<T> {
        await client.query('SET SESSION AUTHORIZATION sara_app')
        try {
          await client.query(
            `SELECT set_config('app.tenant_id',$1,true),
                    set_config('app.user_id',$2,true),
                    set_config('app.tenant_role','admin',true),
                    set_config('app.is_platform_admin','false',true)`,
            [tenantId, userId]
          )
          await client.query("SET LOCAL statement_timeout = '30s'")
          return await fn()
        } finally {
          await client.query('RESET SESSION AUTHORIZATION')
        }
      }

      const explain = async (sql: string, params: unknown[]) => {
        const result = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)
        return summarizePlan(result)
      }

      // ----- WITH INDEX (state created by the migration) -----
      const after = await asApp(tenantA, userA, async () => {
        const emailRows = (await client.query(emailSql, emailParams)).rows
        const emailAllRows = (await client.query(emailAllSql, emailParams)).rows
        const stepRows = (await client.query(stepSql, stepParams)).rows
        const todayCurrentRows = (await client.query(todayCurrentSql, todayCurrentParams)).rows
        const todayTextRows = (await client.query(todayTextSql, todayTextParams)).rows
        return {
          email: { rows: summarizeRows(emailRows), all: summarizeRows(emailAllRows), plan: await explain(emailSql, emailParams) },
          step: { rows: summarizeRows(stepRows), plan: await explain(stepSql, stepParams) },
          todayCurrent: { rows: summarizeRows(todayCurrentRows), plan: await explain(todayCurrentSql, todayCurrentParams) },
          todayText: { rows: summarizeRows(todayTextRows), plan: await explain(todayTextSql, todayTextParams) },
        }
      })

      // ----- WITHOUT INDEX (drop inside this rolled-back transaction for the baseline plan) -----
      for (const indexName of [...Object.values(INDEXES), TODAY_PROBE]) {
        await client.query(`DROP INDEX public.${indexName}`)
      }
      const before = await asApp(tenantA, userA, async () => {
        const emailRows = (await client.query(emailSql, emailParams)).rows
        const emailAllRows = (await client.query(emailAllSql, emailParams)).rows
        const stepRows = (await client.query(stepSql, stepParams)).rows
        const todayCurrentRows = (await client.query(todayCurrentSql, todayCurrentParams)).rows
        const todayTextRows = (await client.query(todayTextSql, todayTextParams)).rows
        return {
          email: { rows: summarizeRows(emailRows), all: summarizeRows(emailAllRows), plan: await explain(emailSql, emailParams) },
          step: { rows: summarizeRows(stepRows), plan: await explain(stepSql, stepParams) },
          todayCurrent: { rows: summarizeRows(todayCurrentRows), plan: await explain(todayCurrentSql, todayCurrentParams) },
          todayText: { rows: summarizeRows(todayTextRows), plan: await explain(todayTextSql, todayTextParams) },
        }
      })
      evidence.before = before
      evidence.after = after

      // Equality/order/count: same rows for the exact query and the full ordered set.
      assert.deepEqual(after.email.rows, before.email.rows, 'email result changed')
      assert.deepEqual(after.email.all, before.email.all, 'email full ordered set changed')
      assert.equal(after.email.rows.count, 1, 'email exact query must return one row')
      assert.equal(after.email.all.count, 2, 'email full set must contain the two in-window live rows')
      assert.equal(after.email.rows.sample[0].id, matchNewest, 'email order must pick newest in-window row')
      assert.deepEqual(after.step.rows, before.step.rows, 'step receipt result changed')
      assert.equal(after.step.rows.count, 1, 'step query must return only the owned chat-thread receipt')
      assert.equal(after.step.rows.sample[0]?.tool_scope_snapshot_json?.fixture, 'ownerA', 'step query returned a foreign/source-mismatched receipt')
      assert.deepEqual(after.todayCurrent.rows, before.todayCurrent.rows, 'today current query result changed')
      assert.deepEqual(after.todayText.rows, before.todayText.rows, 'today text query result changed')
      assert.deepEqual(after.todayCurrent.rows, after.todayText.rows, 'canonical text bounds differ from timestamptz bounds on the fixture')

      // Index use/benefit for the two kept indexes.
      assert.ok(after.email.plan.indexes.includes(INDEXES.email), 'email index not used')
      assert.ok(!before.email.plan.indexes.includes(INDEXES.email), 'email baseline unexpectedly used the index')
      assert.ok(after.email.plan.root_buffers < before.email.plan.root_buffers, 'email buffers did not improve')
      assert.ok(after.step.plan.indexes.includes(INDEXES.step), 'step index not used')
      assert.ok(!before.step.plan.indexes.includes(INDEXES.step), 'step baseline unexpectedly used the index')
      assert.ok(after.step.plan.root_buffers < before.step.plan.root_buffers, 'step buffers did not improve')

      // Removed Today candidate: record whether the unchanged current query would use the
      // probe index at all and whether buffers improve. Removal is valid only if not used or
      // not beneficial; the kept-index assertions above stay hard.
      evidence.today_removed_probe = {
        probe_index: TODAY_PROBE,
        current_query_uses_probe: after.todayCurrent.plan.indexes.includes(TODAY_PROBE),
        current_buffers_before: before.todayCurrent.plan.root_buffers,
        current_buffers_after: after.todayCurrent.plan.root_buffers,
        current_buffers_improved: after.todayCurrent.plan.root_buffers < before.todayCurrent.plan.root_buffers,
        text_variant_query_uses_probe: after.todayText.plan.indexes.includes(TODAY_PROBE),
        text_variant_buffers_before: before.todayText.plan.root_buffers,
        text_variant_buffers_after: after.todayText.plan.root_buffers,
        current_after: after.todayCurrent.plan,
        current_before: before.todayCurrent.plan,
        text_after: after.todayText.plan,
        text_before: before.todayText.plan,
        note:
          "Current query casts (run->>'started_at')::timestamptz (STABLE); only the partial predicate can match the probe index, not the timestamp range. Index removed from migration unless evidence shows current-query use with improved buffers.",
      }

      // RLS / tenant / source / visibility checks with real sara_app identity.
      const todayAggregateEmpty = (rows: AnyRecord[]) =>
        rows.length === 1 && String(rows[0]?.n) === '0' && rows[0]?.started_at === null
      const emailBDenied = await asApp(tenantB, userB, async () => {
        const emailARows = await client.query(emailSql, emailParams)
        const stepARows = await client.query(stepSql, stepParams)
        const todayARows = await client.query(todayCurrentSql, todayCurrentParams)
        assert.equal(emailARows.rowCount, 0, 'tenant B RLS exposed tenant A email')
        assert.equal(stepARows.rowCount, 0, 'tenant B RLS exposed tenant A step')
        assert.ok(
          todayAggregateEmpty(todayARows.rows),
          'tenant B RLS exposed tenant A today aggregate: ' + JSON.stringify(todayARows.rows)
        )
        return {
          emailA: emailARows.rowCount,
          stepA: stepARows.rowCount,
          todayA: todayARows.rows[0],
        }
      })
      const securityA = await asApp(tenantA, userA, async () => {
        // Cross-tenant parameters under tenant A's app context must stay hidden by RLS.
        const crossTenantEmail = await client.query(emailSql, [tenantB, userB, accountB, 'imap', targetSubject, windowFrom.toISOString(), windowTo.toISOString()])
        const crossTenantStep = await client.query(stepSql, [tenantB, userB, likePattern])
        const crossTenantToday = await client.query(todayCurrentSql, [tenantB, userB, todayFrom.toISOString(), todayTo.toISOString()])
        const ownEmail = await client.query(emailSql, emailParams)
        const ownStep = await client.query(stepSql, stepParams)
        const ownToday = await client.query(todayCurrentSql, todayCurrentParams)
        // Query-level user scope: ownerA must not see strangerA's owned-thread receipt.
        const strangerStep = await client.query(stepSql, [tenantA, strangerA, likePattern])
        // Today RLS additionally scopes by app.user_id; userA2's rows must stay hidden.
        const otherUserToday = await client.query(todayCurrentSql, [tenantA, userA2, todayFrom.toISOString(), todayTo.toISOString()])
        assert.equal(crossTenantEmail.rowCount, 0, 'cross-tenant email query returned rows')
        assert.equal(crossTenantStep.rowCount, 0, 'cross-tenant step query returned rows')
        assert.ok(
          todayAggregateEmpty(crossTenantToday.rows),
          'cross-tenant today aggregate returned rows: ' + JSON.stringify(crossTenantToday.rows)
        )
        assert.equal(ownEmail.rowCount, 1, 'owner email row missing')
        assert.equal(ownStep.rowCount, 1, 'owner step row missing')
        assert.ok(
          Number(ownToday.rows[0]?.n) > 0,
          'owner today aggregate empty: ' + JSON.stringify(ownToday.rows)
        )
        assert.equal(strangerStep.rowCount, 1, 'stranger own receipt missing')
        assert.equal(strangerStep.rows[0]?.tool_scope_snapshot_json?.fixture, 'strangerA', 'user scope crossed to another owner')
        assert.ok(!ownStep.rows.some((row) => row.tool_scope_snapshot_json?.fixture === 'strangerA'), 'owner query returned stranger receipt')
        assert.ok(!ownStep.rows.some((row) => row.tool_scope_snapshot_json?.fixture === 'badSource'), 'source filter returned task-source session receipt')
        assert.ok(
          todayAggregateEmpty(otherUserToday.rows),
          'today RLS exposed another user: ' + JSON.stringify(otherUserToday.rows)
        )
        return {
          crossTenantEmail: crossTenantEmail.rowCount,
          crossTenantStep: crossTenantStep.rowCount,
          crossTenantToday: crossTenantToday.rows[0],
          ownEmail: ownEmail.rowCount,
          ownStep: ownStep.rowCount,
          ownToday: ownToday.rows[0],
          strangerStep: strangerStep.rowCount,
          ownStepFixtures: ownStep.rows.map((row) => row.tool_scope_snapshot_json?.fixture),
          otherUserToday: otherUserToday.rows[0],
        }
      })
      evidence.security = { tenantA: securityA, tenantBDenied: emailBDenied }
      evidence.visibility_note = 'None of the read paths has a no_ai predicate or object_ref join; the indexes only narrow access, RLS/tenant/owner/source/deleted filters are unchanged. Today query still exercised as a removed-candidate baseline only.'

      evidence.results = {
        email_exact: after.email.rows,
        email_all: after.email.all,
        step_exact: after.step.rows,
        today_current: after.todayCurrent.rows,
        today_text: after.todayText.rows,
      }
      await client.query('ROLLBACK')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      evidence.result = 'FAIL'
      evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
      if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, `${JSON.stringify(evidence, null, 2)}\n`)
      throw error
    }
    evidence.result = 'PASS'
    const output = JSON.stringify(evidence, null, 2)
    if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, `${output}\n`)
    console.log(output)
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
