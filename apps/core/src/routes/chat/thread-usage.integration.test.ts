import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { expect, it } from 'vitest'
import { chatThreadOverviewSchema } from '@sara/contracts'
import type { Database } from '../../config/database'
import { threadUsageQuery } from '../../db/repositories/chatThreadUsage'
import { KyselyProviderAttemptLedger } from '../../ai-runtime/usage/providerAttempt'
import { hasUnexpiredChatProviderAttempt } from '../../services/AiEmployeeChatRunRecoveryService'
import { projectThreadOverview } from './thread-usage'

const id = (n: number) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const tenant = id(1), owner = id(2), member = id(3), thread = id(4), copy = id(5), branch = id(6)
const session = id(7), run = id(8), message = id(9), deleted = id(10), answer = id(11)

// The integration guard checks the isolated database. Only the transaction's temporary tables are used.
it('executes the overview SQL for one chat, a copy, a branch and other readers', async () => {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }),
  }) })
  try {
    await db.transaction().execute(async trx => {
      await sql.raw(`
        CREATE TEMP TABLE chat_threads(id uuid, tenant_id uuid, owner_user_id uuid, is_archived bool,
          visibility text, assigned_agent_id uuid, created_at timestamptz, usage_links_from_start bool) ON COMMIT DROP;
        CREATE TEMP TABLE user_settings(user_id uuid, tenant_id uuid, key text, value jsonb) ON COMMIT DROP;
        CREATE TEMP TABLE chat_messages(id uuid, thread_id uuid, agent_session_run_id uuid, agent_session_id uuid,
          created_at timestamptz, role text, semantic_type text, superseded_by_message_id uuid, deleted_at timestamptz,
          chat_turn_id uuid, message_params jsonb) ON COMMIT DROP;
        CREATE TEMP TABLE agent_session(id uuid, tenant_id uuid, source_entity_type text, source_entity_id uuid) ON COMMIT DROP;
        CREATE TEMP TABLE agent_session_run(id uuid, tenant_id uuid, session_id uuid, started_at timestamptz, finished_at timestamptz,
          agent_loop_version text, execution_mode text, model_id text, tool_scope_snapshot_json jsonb) ON COMMIT DROP;
        CREATE TEMP TABLE ai_provider_attempt(id uuid, tenant_id uuid, thread_id text, message_id text, run_id text, workload text,
          runtime_key text, resolved_provider text, protocol text, resolved_model text, started_at timestamptz, retry_number int, chat_origin_run_id text) ON COMMIT DROP;
        CREATE TEMP TABLE ai_provider_attempt_outcome(attempt_id uuid, tenant_id uuid, reported_model text, terminal_status text,
          usage_quality text, ended_at timestamptz, latency_ms int, input_tokens bigint, cached_input_tokens bigint,
          cache_write_input_tokens bigint, output_tokens bigint, reasoning_tokens bigint, audio_input_tokens bigint,
          audio_output_tokens bigint, total_tokens bigint) ON COMMIT DROP;
        CREATE TEMP TABLE ai_usage_cost_event(tenant_id uuid, attempt_id uuid, sku text, unit text, currency text, event_type text,
          quantity bigint, amount_micros bigint, price_version_id uuid) ON COMMIT DROP;
        CREATE TEMP TABLE ai_pricing_version(id uuid, tenant_id uuid, prompt_tokens_min bigint, prompt_tokens_max bigint,
          unit_quantity bigint, rate_micros bigint) ON COMMIT DROP;
        CREATE TEMP TABLE chat_turn(id uuid, tenant_id uuid, thread_id uuid, status text, created_at timestamptz,
          completed_at timestamptz, final_message_id uuid) ON COMMIT DROP;
        CREATE TEMP TABLE agent_session_event(id uuid, tenant_id uuid, session_id uuid, run_id uuid,
          occurred_at timestamptz, created_at timestamptz, event_type text, event_payload jsonb) ON COMMIT DROP;
        CREATE TEMP TABLE agent_session_step(run_id uuid, tenant_id uuid, status text, result_status text, handler_kind text) ON COMMIT DROP;
        CREATE TEMP TABLE chat_message_attachments(message_id uuid, tenant_id uuid, type text) ON COMMIT DROP;
        CREATE TEMP TABLE object_ref(id uuid, tenant_id uuid, object_id uuid, object_type text, no_ai_usage bool, deleted_at timestamptz) ON COMMIT DROP;
        CREATE TEMP TABLE atomic_unit_head(subject_object_ref_id uuid, tenant_id uuid, workspace_key uuid, label_key text,
          exposure_state text) ON COMMIT DROP;

        INSERT INTO chat_threads SELECT t, '${tenant}', '${owner}', false, 'private', null,
          CASE WHEN t = '${thread}' THEN now()-interval '1 day' ELSE now() END, t = '${copy}'
          FROM unnest(ARRAY['${thread}', '${copy}', '${branch}']::uuid[]) t;
        INSERT INTO agent_session VALUES ('${session}','${tenant}','chat_thread','${thread}');
        INSERT INTO agent_session_run VALUES ('${run}','${tenant}','${session}',now()-interval '2 seconds',now(),
          'canonical','active',null,'{"context_budget":{"context_window_tokens":1000000}}');
        INSERT INTO chat_messages(id,thread_id,created_at,role,semantic_type,agent_session_run_id,agent_session_id,chat_turn_id) VALUES
          ('${message}','${thread}',now(),'user','plain',null,null,null),
          ('${answer}','${thread}',now(),'assistant','plain','${run}','${session}','${id(12)}'),
          ('${deleted}','${thread}',now()+interval '1 second','assistant','plain','${run}','${session}',null);
        INSERT INTO chat_messages(id,thread_id,role,semantic_type,message_params)
          SELECT gen_random_uuid(),t.id,m.role,m.semantic_type,jsonb_build_object('copied_from',m.id)
          FROM chat_threads t CROSS JOIN chat_messages m WHERE t.id <> '${thread}' AND (t.id = '${copy}' OR m.role='user');
        INSERT INTO chat_turn VALUES ('${id(12)}','${tenant}','${thread}','completed',now(),now(),'${answer}'),
          (gen_random_uuid(),'${tenant}','${thread}','cancelled',now(),now(),null),
          (gen_random_uuid(),'${tenant}','${thread}','failed',now(),now(),null);
        INSERT INTO chat_message_attachments VALUES ('${message}','${tenant}','asset'), ('${deleted}','${tenant}','asset');
        INSERT INTO agent_session_step VALUES ('${run}','${tenant}','failed','error','native_tool_use'),
          ('${run}','${tenant}','completed','success','runtime_meta');
        INSERT INTO agent_session_event VALUES (gen_random_uuid(),'${tenant}','${session}','${run}',now(),now(),'harness.intervention',
          '{"kind":"compaction","size_unit":"estimated_tokens","size_before":500,"size_after":300}');
        INSERT INTO object_ref VALUES ('${id(13)}','${tenant}','${thread}','chat_thread',false,null);
        INSERT INTO atomic_unit_head VALUES ('${id(13)}','${tenant}','00000000-0000-0000-0000-000000000000','sara.chat_note','active');

        INSERT INTO ai_provider_attempt
        SELECT attempt::uuid,'${tenant}',tid,mid,rid,work,work,'fixture','openai_chat_completions','model',
          now()+seq*interval '1 second',retry FROM (VALUES
          ('${id(20)}','${thread}','${message}','${run}','canonical_agent.chat',0,0),
          ('${id(21)}',null,'${message}','${run}','canonical_agent.chat',1,1),
          ('${id(22)}',null,null,'${run}','chat.tool_intent_normalizer',2,0),
          ('${id(23)}',null,'${deleted}',null,'prepared.chunk_embedding',3,0),
          ('${id(24)}','${thread}',null,null,'document.page_read',4,0),
          ('${id(25)}','${branch}','${message}','${run}','chat.title',5,0)
        ) v(attempt,tid,mid,rid,work,seq,retry);
        UPDATE ai_provider_attempt SET chat_origin_run_id=run_id, run_id=null WHERE id='${id(22)}';
        INSERT INTO ai_provider_attempt_outcome(attempt_id,tenant_id,terminal_status,usage_quality,input_tokens,cached_input_tokens,output_tokens,total_tokens)
          VALUES ('${id(20)}','${tenant}','failed','provider_reported',9,0,1,10),
          ('${id(21)}','${tenant}','succeeded','provider_reported',100,70,20,120),
          ('${id(22)}','${tenant}','succeeded','provider_reported',4,null,2,6),
          ('${id(23)}','${tenant}','succeeded','provider_reported',5,null,null,5),
          ('${id(25)}','${tenant}','succeeded','provider_reported',2,null,1,3);
        INSERT INTO ai_pricing_version VALUES ('${id(31)}',null,0,1000,1000,100);
        INSERT INTO ai_usage_cost_event VALUES ('${tenant}','${id(21)}','input_tokens','token','USD','estimated',30,3,'${id(31)}');
      `).execute(trx)
      async function read(key = thread, user = owner, scope = tenant) {
        const { rows: [row] } = await threadUsageQuery(trx, scope, key, user, true).execute(trx)
        return row && chatThreadOverviewSchema.parse(projectThreadOverview(key, row))
      }
      expect(await read(thread, member)).toBeUndefined()
      expect(await read(thread, owner, id(99))).toBeUndefined()
      expect((await read(copy))?.usage?.total).toMatchObject({ requests: 0, total_tokens: 0 })
      expect((await read(branch))?.usage?.total).toMatchObject({ requests: 1, total_tokens: 3 })
      expect((await read(copy))?.usage?.coverage.notice).toBeNull()
      expect((await read(branch))?.usage?.coverage.notice).toBe('before_links')
      expect((await read(copy))?.usage?.copied_history).toBe(true)
      expect((await read(branch))?.usage?.copied_history).toBe(true)
      const before = await read()
      expect(before?.usage?.copied_history).toBe(false)
      expect(before?.usage?.coverage).toEqual({ notice: 'before_recording_and_links', recording_started_at: expect.any(String) })
      expect(before?.usage?.files).toBe(2)
      await sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${deleted}`.execute(trx)
      const result = await read()
      const usage = result!.usage!
      expect(result?.notebook_count).toBe(1)
      expect(usage.total).toEqual(before?.usage?.total)
      expect(usage.total).toMatchObject({ requests: 5, total_tokens: 141, counted_tokens: 136, missing_usage: 1,
        failed: { requests: 1, total_tokens: 10 }, repeated: { requests: 1, total_tokens: 120 } })
      expect(usage.breakdown.reduce((sum, line) => sum + (line.total_tokens ?? 0), 0)).toBe(usage.total.total_tokens)
      expect(usage.breakdown.find(line => line.workload === 'document.page_read')?.total_tokens).toBeNull()
      expect(usage.breakdown.flatMap(line => line.price_tiers)).toMatchObject([
        { rate_micros: '100', amount_micros: '3', currency: 'USD', quantity: '30' },
      ])
      expect(usage.last_answer).toMatchObject({ duration_ms: 2000, requests: 3, total_tokens: 136,
        main: { requests: 2, total_tokens: 130 }, helpers: { requests: 1, total_tokens: 6 } })
      expect(usage.context).toMatchObject({ context_used_tokens: 100, new_input_tokens: 30 })
      expect(usage).toMatchObject({ files: 1, tools: { calls: 1, failed: 1 },
        turns: { answered: 1, stopped: 1, failed: 1 },
        compacts: { count: 1, events: [{ tokens_before: 500, tokens_after: 300 }] } })
      // A turnless message newer than its chat (greeting) is no copy; an older one is, also without a named original.
      await sql`INSERT INTO chat_threads VALUES (${id(14)},${tenant},${owner},false,'private',null,now(),true)`.execute(trx)
      await sql`INSERT INTO chat_messages(id,thread_id,created_at,role,semantic_type)
        VALUES (${id(15)},${id(14)},now()+interval '1 second','assistant','plain')`.execute(trx)
      expect((await read(id(14)))?.usage?.copied_history).toBe(false)
      await sql`UPDATE chat_messages SET created_at=now()-interval '1 hour' WHERE id=${id(15)}`.execute(trx)
      expect((await read(id(14)))?.usage?.copied_history).toBe(true)
      expect(await read(copy, member)).toBeUndefined()
      await sql`UPDATE chat_threads SET visibility='tenant' WHERE id=${thread}`.execute(trx)
      expect(await read(thread, member)).toMatchObject({ notebook_count: 0, usage: { total: usage.total } })
      expect(await read(thread, member, id(99))).toBeUndefined()
      await sql`INSERT INTO user_settings VALUES (${owner},${tenant},'sara.proactive',jsonb_build_object('thread_id',${thread}::text))`.execute(trx)
      expect(await read(thread, member)).toBeUndefined()
      await sql`DELETE FROM chat_messages WHERE thread_id=${thread}`.execute(trx)
      await sql`DELETE FROM chat_threads WHERE id=${thread}`.execute(trx)
      expect((await read(copy))?.usage?.copied_history).toBe(true)
      expect((await read(branch))?.usage?.copied_history).toBe(true)
    })
    // A real ledger write against the isolated schema, with the same run key used by
    // retry, recovery, cost and trace readers. No worker or live provider is involved.
    await db.transaction().execute(async trx => {
      await sql.raw(`
        CREATE TEMP TABLE ai_provider_attempt (LIKE public.ai_provider_attempt INCLUDING DEFAULTS,
          UNIQUE(tenant_id, idempotency_key)) ON COMMIT DROP;
        CREATE TEMP TABLE ai_provider_attempt_outcome(tenant_id uuid, attempt_id uuid) ON COMMIT DROP;
      `).execute(trx)
      const ledger = new KyselyProviderAttemptLedger(trx)
      const now = new Date()
      const info = { tenantId: tenant, threadId: thread, runId: run, actorKind: 'user' as const,
        actorUserId: owner, logicalRequestId: id(39), retryNumber: 0, lane: 'chat', provider: 'fixture',
        resolvedProvider: 'fixture', requestedModel: 'model', resolvedModel: 'model', streamRequested: false,
        endpointFingerprint: '0'.repeat(64), startedAt: now, deadlineAt: new Date(now.getTime() + 60000) }
      const readExecution = () => trx.selectFrom('ai_provider_attempt').select(['id', 'trace_id'])
        .where('tenant_id', '=', tenant).where('run_id', '=', run).execute()
      const addHelper = (n: number) => ledger.start({ ...info, attemptId: id(n), idempotencyKey: id(n), traceId: id(n),
        workload: 'prepared.query_embedding', runtimeKey: 'prepared.embedding.query', protocol: 'openai_embeddings',
        runAttributionOnly: true })
      await addHelper(40)
      expect(await readExecution()).toEqual([])
      expect(await hasUnexpiredChatProviderAttempt(trx, tenant, run, now)).toBe(false)
      await ledger.start({ ...info, attemptId: id(41), idempotencyKey: id(41), traceId: id(41),
        workload: 'canonical_agent.chat', runtimeKey: 'canonical_agent.chat', protocol: 'openai_chat_completions' })
      await addHelper(42)
      expect(await readExecution()).toEqual([{ id: id(41), trace_id: id(41) }])
      expect(await hasUnexpiredChatProviderAttempt(trx, tenant, run, now)).toBe(true)
      expect((await sql`SELECT id FROM ai_provider_attempt WHERE tenant_id=${tenant}
        AND chat_origin_run_id=${run} ORDER BY id`.execute(trx)).rows).toEqual([{ id: id(40) }, { id: id(42) }])
    })
  } finally { await db.destroy() }
})
