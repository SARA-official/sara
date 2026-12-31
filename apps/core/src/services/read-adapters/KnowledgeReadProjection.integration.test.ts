import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, expect, it } from 'vitest'
import { createTenantContextTestDb, createTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { bindKnowledgeScope, writeKnowledgeBlock } from '../../db/repositories/knowledgeReadIndex'
import { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch, readKnowledgeSymbol, readReadyKnowledgeEpoch,
  refreshKnowledgeReadKeys, type KnowledgeReadScope } from './KnowledgeReadProjection'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const admin = createTestDb()
const db = createTenantContextTestDb()
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

const catalog = `SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner),c.relacl::text,
  (SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull)
    ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
  (SELECT jsonb_agg(pg_get_constraintdef(k.oid,true) ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
  (SELECT jsonb_agg(pg_get_expr(p.polqual,p.polrelid) ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid=c.oid) AS policies
  FROM pg_class c WHERE c.relnamespace='public'::regnamespace
    AND c.relname ~ '^knowledge_read_(member|term|symbol|route|slice|epoch)_v1$'`

it('matches fresh Schema V1 and an upgrade from S2 in both directions', async () => {
  const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('CREATE TEMP TABLE fresh AS ' + catalog)
    await client.query(`DO $undo$
      DECLARE t record;
      BEGIN
        FOR t IN SELECT tgrelid::regclass AS rel,tgname FROM pg_trigger
          WHERE tgfoid='public.knowledge_delivery_changed()'::regprocedure
            AND tgrelid::regclass::text NOT IN ('atomic_unit','atomic_unit_derivation_source','atomic_unit_evidence','object_ref',
              'atomic_unit_head','atomic_unit_transition','atomic_unit_assessment','atomic_unit_trash',
              'atomic_unit_supersession_note','atomic_unit_object_link','tenant','user_roles','user_profiles','chat_threads')
        LOOP EXECUTE format('DROP TRIGGER %I ON %s',t.tgname,t.rel); END LOOP;
      END $undo$;
      DROP FUNCTION public.refresh_knowledge_read_boundary();
      DROP FUNCTION public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb);
      DROP TABLE public.knowledge_read_slice_v1,public.knowledge_read_route_v1,public.knowledge_read_symbol_v1,
        public.knowledge_read_term_v1,public.knowledge_read_member_v1;
      ALTER TABLE public.knowledge_read_epoch_v1 DROP COLUMN tracked_revision,DROP COLUMN changed_ids;`)
    const migrations = resolve(__dirname, '../../../../../database/migrations')
    const original = readFileSync(resolve(migrations, 'V20261215150000__knowledge_delivery_projection.sql'), 'utf8')
    await client.query(original.slice(original.indexOf('CREATE FUNCTION public.knowledge_delivery_changed'),
      original.indexOf('REVOKE ALL ON FUNCTION public.knowledge_delivery_changed')).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'))
    await client.query(readFileSync(resolve(migrations, 'V20261216211000__knowledge_read_postings.sql'), 'utf8'))
    await client.query('RESET ROLE')
    const result = await client.query(`WITH upgraded AS (${catalog})
      SELECT count(*)::int AS differences FROM ((TABLE pg_temp.fresh EXCEPT ALL TABLE upgraded)
        UNION ALL (TABLE upgraded EXCEPT ALL TABLE pg_temp.fresh)) delta`)
    expect(result.rows).toEqual([{ differences: 0 }])
    console.info('knowledge_read_postings_upgrade', result.rows)
  } finally {
    await client.query('ROLLBACK')
    await client.end()
  }
})

it('retires only the S81 derivative and preserves the search GIN across rollback and reapply', async () => {
  const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  const migration = (name: string) => readFileSync(resolve(__dirname, '../../../../../database/migrations', name), 'utf8')
  const inventory = async () => (await client.query(`
    SELECT (SELECT count(*)::int FROM pg_trigger WHERE starts_with(tgname,'topic_delta_')) AS triggers,
      (SELECT count(*)::int FROM pg_proc WHERE pronamespace='public'::regnamespace AND
        (starts_with(proname,'development_topic_') OR proname='publish_development_topic_set')) AS functions,
      (to_regclass('public.development_topic_candidate_set') IS NOT NULL)::int AS relation,
      (to_regclass('public.atomic_unit_dev_vocabulary_simple_idx') IS NOT NULL)::int AS expression_index,
      EXISTS (SELECT FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
        WHERE i.indrelid='public.atomic_unit'::regclass AND i.indisvalid AND a.amname='gin'
        AND pg_get_indexdef(i.indexrelid,1,true)='search_tsv') AS search_gin`)).rows
  const retired = [{ triggers: 0, functions: 0, relation: 0, expression_index: 0, search_gin: true }]
  const installed = [{ triggers: 30, functions: 5, relation: 1, expression_index: 1, search_gin: true }]
  await client.connect()
  try {
    await client.query('BEGIN')
    expect(await inventory()).toEqual(retired)
    await client.query('CREATE TEMP TABLE fresh_reader AS ' + catalog)
    await client.query(migration('V20261216183000__development_topic_candidate_set.sql'))
    await client.query('RESET ROLE; SAVEPOINT installed')
    for (const attempt of ['rehearsal', 'reapply']) {
      expect(await inventory()).toEqual(installed)
      await client.query(migration('V20261217130000__retire_development_topic_candidate_set.sql'))
      await client.query('RESET ROLE')
      expect(await inventory()).toEqual(retired)
      if (attempt === 'rehearsal') await client.query('ROLLBACK TO installed')
    }
    const delta = await client.query(`WITH upgraded AS (${catalog})
      (TABLE pg_temp.fresh_reader EXCEPT ALL TABLE upgraded)
      UNION ALL (TABLE upgraded EXCEPT ALL TABLE pg_temp.fresh_reader)`)
    expect(delta.rows).toEqual([])
  } finally {
    await client.query('ROLLBACK')
    await client.end()
  }
})

it('publishes the whole admitted snapshot, fences stale writers and revokes every posting family', async () => {
  await sql`INSERT INTO public.user_roles (tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'admin')
    ON CONFLICT DO NOTHING`.execute(admin)
  const threadId = randomUUID(), humanId = randomUUID(), assistantId = randomUUID()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId,
    owner_user_id: userId, visibility: 'private', title: 'Fictional planning conversation',
  } as never).execute()
  await admin.insertInto('chat_messages').values([
    { id: humanId, thread_id: threadId, role: 'user', content: 'Fictional milestone is Friday.', ai_context_enabled: true },
    { id: assistantId, thread_id: threadId, role: 'assistant', content: 'Fictional checklist has two items.', ai_context_enabled: true },
  ] as never).execute()
  const subjectRef = randomUUID(), sourceRef = randomUUID(), unitId = randomUUID(), assessmentId = randomUUID()
  const sourceHash = createHash('sha256').update('Fictional milestone is Friday.').digest()
  const headHash = createHash('sha256').update(unitId).digest(), operationId = randomUUID()
  await admin.insertInto('object_ref').values([
    { id: subjectRef, tenant_id: tenantId, object_type: 'chat_thread', object_id: threadId,
      source_kind: 'user_created', source_hash: headHash.toString('hex'), no_ai_usage: false },
    { id: sourceRef, tenant_id: tenantId, object_type: 'chat_message', object_id: humanId,
      source_kind: 'user_created', source_hash: sourceHash.toString('hex'), no_ai_usage: false },
  ] as never).execute()
  // Isolated immutable ledger fixture. The head is installed through its real transition fence.
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
    subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
    unit_type: 'fact', label_key: 'chat.source_fact', label_schema_version: 1, value_type: 'structured',
    value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Fictional milestone is Friday.' } },
    qualifiers_json: {}, qualifier_schema_version: 1, observed_at: new Date('2024-01-01T00:00:00Z'),
    semantic_fingerprint: headHash, canonical_meaning_hash: headHash, fingerprint_contract_version: 1,
    creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
    sensitivity: 'internal', retention_class: 'tenant_memory',
  } as never).execute()
  await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
    unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
    source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
    label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1', assessment_operation_id: randomUUID(),
  } as never).execute()
  await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
    consumption_role: 'origin', observed_at: new Date('2024-01-01T00:00:00Z'), sensitivity: 'internal',
    origin_operation_id: randomUUID(), canonical_address_hash: headHash,
  } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
    reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date(),
  } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
    reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
    new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
    expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId, effective_at: new Date(),
  } as never).execute()
  await admin.insertInto('atomic_unit_head').values({ id: randomUUID(), tenant_id: tenantId,
    subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
    label_key: 'chat.source_fact', label_semantic_major_version: 1, cardinality_key: unitId,
    head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
    exposure_state: 'active', head_version: 1, winning_operation_id: operationId,
  } as never).execute()
  const scope: KnowledgeReadScope = { tenantId, userId, mode: 'chat', receiver: 'test', threadId,
    question: 'TEST 1.119 milestone', sourceState: 'active', model: { provider: 'test', model: 'test', dimensions: 3 } }
  await runWithDatabaseTenantContext(actor, async () => {
    const build = () => buildKnowledgeReadEpoch(db, scope)
    const first = await build()
    expect(first.admitted.map(row => row.candidate.id)).toContain(unitId)
    const epoch = await publishKnowledgeReadEpoch(db, first)
    expect(epoch).toBeTruthy()
    const counts = (overrides: Partial<typeof actor> = {}) => runWithDatabaseTenantContext({ ...actor, ...overrides },
      () => db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, first.digest)
        return (await sql<{ n: number }>`SELECT count(*)::int n FROM (
          SELECT epoch FROM public.knowledge_read_member_v1 UNION ALL SELECT epoch FROM public.knowledge_read_term_v1
          UNION ALL SELECT epoch FROM public.knowledge_read_symbol_v1 UNION ALL SELECT epoch FROM public.knowledge_read_route_v1
          UNION ALL SELECT epoch FROM public.knowledge_read_slice_v1) visible`.execute(trx)).rows[0]!.n
      }))
    await db.transaction().execute(async trx => {
      expect((await readReadyKnowledgeEpoch(trx, scope))?.epoch).toBe(epoch)
      const rows = await sql<{ symbol_id: string; kind: string; token_ciphertext: Buffer }>`
        SELECT kind,symbol_id,token_ciphertext FROM public.knowledge_read_symbol_v1 WHERE kind='word'`.execute(trx)
      expect(rows.rows.map(s => readKnowledgeSymbol(tenantId, first.digest, s.kind, s.symbol_id, s.token_ciphertext))).toContain('milestone')
      expect((await sql`SELECT FROM public.knowledge_read_term_v1 WHERE df<1 OR cardinality(ds)<>cardinality(tf)`.execute(trx)).rows).toEqual([])
      const access = await sql<{ n: number }>`SELECT count(*)::int n FROM pg_class WHERE relname ~ '^knowledge_read_(member|symbol|route|term|slice)_v1$'
        AND relforcerowsecurity AND relrowsecurity AND current_user='sara_app'
        AND NOT has_table_privilege('sara_app',oid,'INSERT,UPDATE,DELETE')`.execute(trx)
      expect(access.rows[0]!.n).toBe(5)
    })
    expect(await counts()).toBeGreaterThan(0)
    expect(await counts({ tenantId: '22222222-2222-4222-8222-222222222222' })).toBe(0)
    expect(await counts({ userId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3' })).toBe(0)

    await admin.insertInto('chat_messages').values({
      id: randomUUID(), thread_id: threadId, role: 'user', content: 'TEST unrelated append', ai_context_enabled: true,
    } as never).execute()
    expect(await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))).toMatchObject({ epoch })

    // Expire the persisted clock without touching a source. The background build
    // must advance the fence before taking its own read-only snapshot.
    await sql`UPDATE public.knowledge_delivery_revision SET next_validity_change_at=statement_timestamp()-interval '1 second'
      WHERE tenant_id=${tenantId}::uuid`.execute(admin)
    expect(await counts()).toBe(0)
    const advanced = await build()
    expect(BigInt(advanced.revision.policy_revision)).toBe(BigInt(first.revision.policy_revision) + 1n)
    expect(advanced.revision.next_boundary).toBeNull()
    const advancedEpoch = await publishKnowledgeReadEpoch(db, advanced)
    expect(advancedEpoch).toBeTruthy()
    expect(await counts()).toBeGreaterThan(0)

    // A known changed key takes the incremental path. A new assessment
    // must re-admit the current head even if it still selects the first one.
    await admin.insertInto('atomic_unit_assessment').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
      resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
      source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
      label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1', assessment_operation_id: randomUUID(),
    } as never).execute()
    expect(await counts()).toBe(0)
    const delta = await buildKnowledgeReadEpoch(db, scope, { previous: advancedEpoch!, keys: [unitId] })
    expect(delta.admitted.map(row => row.candidate.id)).toEqual([unitId])
    const incremental = await publishKnowledgeReadEpoch(db, delta)
    expect(incremental).toBeTruthy()
    expect(await counts()).toBeGreaterThan(0)

    // Interleave a second connection after staging but before the SQL publication lock.
    await admin.updateTable('chat_messages').set({ content: 'TEST 1.119 changed' }).where('id', '=', humanId).execute()
    expect(await counts()).toBe(0)
    const changed = await build()
    const rollback = new Error('rollback isolated draft')
    await expect(db.transaction().execute(async trx => {
      await bindKnowledgeScope(trx, first.digest)
      const draft = randomUUID()
      expect(await writeKnowledgeBlock(trx, draft, changed.revision, 'start', {})).toBe('0')
      await admin.updateTable('chat_messages').set({ ai_context_enabled: false }).where('id', '=', humanId).execute()
      // Finish locks the revision row before it reads the draft, so a
      // write during the draft leaves it alive with that key pending (0); the
      // publisher then rewrites the key instead of deleting the draft.
      expect(await writeKnowledgeBlock(trx, draft, changed.revision, 'finish', {})).toBe('0')
      throw rollback
    })).rejects.toBe(rollback)
    expect(await publishKnowledgeReadEpoch(db, changed)).toBeNull()
    expect((await build()).admitted.map(row => row.candidate.id)).not.toContain(unitId)
    await admin.updateTable('chat_messages').set({ ai_context_enabled: true, content: 'Fictional milestone is Friday.' })
      .where('id', '=', humanId).execute()
    const restored = await refreshKnowledgeReadKeys(db, scope, { previous: incremental!, keys: [unitId] })
    expect(restored).toBeTruthy()
    expect(await counts()).toBeGreaterThan(0)
    await admin.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', sourceRef).execute()
    expect(await counts()).toBe(0)
    expect((await build()).admitted.map(row => row.candidate.id)).not.toContain(unitId)
    console.info('knowledge_read_postings', { admitted: first.admitted.length, examined: first.examined,
      foreignTenant: 0, foreignActor: 0, competingPublication: 0, revokedSource: 0, noAI: 0 })
  })
})
