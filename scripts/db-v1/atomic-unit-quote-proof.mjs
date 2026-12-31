// Isolated Schema V1 migration probe. Run only through sara-test-db, never on Demo.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'

assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')
const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
assert.ok(url)
assert.match(new URL(url).pathname, /^\/sara_test_run_/)
const client = new pg.Client({ connectionString: url })
const tenant = '11111111-1111-4111-8111-111111111111'
const user = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ref = randomUUID(), unit = randomUUID(), evidence = randomUUID()
const hash = Buffer.alloc(32, 7)
const migration = readFileSync(new URL('../../database/migrations/V20261106153000__atomic_unit_evidence_quote_text.sql', import.meta.url), 'utf8')
await client.connect()
try {
  await client.query('BEGIN')
  await client.query("SET LOCAL statement_timeout = '30s'")
  const before = await client.query(`SELECT c.oid,c.relfilenode FROM pg_class c
    WHERE c.oid='public.atomic_unit_evidence'::regclass
      OR c.oid IN (SELECT relid FROM pg_partition_tree('public.atomic_unit_candidate_evidence'::regclass))
    ORDER BY c.oid`)
  const installed = await client.query(`SELECT 1 FROM pg_attribute
    WHERE attrelid='public.atomic_unit_evidence'::regclass AND attname='quote_text' AND NOT attisdropped`)
  if (!installed.rowCount) {
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query(migration)
    await client.query('RESET ROLE')
  }
  assert.deepEqual((await client.query(`SELECT c.oid,c.relfilenode FROM pg_class c
    WHERE c.oid='public.atomic_unit_evidence'::regclass
      OR c.oid IN (SELECT relid FROM pg_partition_tree('public.atomic_unit_candidate_evidence'::regclass))
    ORDER BY c.oid`)).rows, before.rows)
  const columns = await client.query(`SELECT attrelid::regclass::text AS relation,attnotnull,atthasdef,atttypid='text'::regtype AS is_text
    FROM pg_attribute WHERE attname='quote_text' AND NOT attisdropped AND
      (attrelid='public.atomic_unit_evidence'::regclass OR attrelid IN
        (SELECT relid FROM pg_partition_tree('public.atomic_unit_candidate_evidence'::regclass))) ORDER BY relation`)
  assert.ok(columns.rowCount >= 2)
  for (const row of columns.rows) assert.deepEqual([row.attnotnull,row.atthasdef,row.is_text],[false,false,true])
  assert.deepEqual((await client.query(`SELECT has_table_privilege('sara_app','public.atomic_unit_evidence','UPDATE') AS unit,
    has_table_privilege('sara_app','public.atomic_unit_candidate_evidence','UPDATE') AS candidate`)).rows[0], {unit:false,candidate:false})
  await client.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.is_platform_admin','true',true)`,[tenant,user])
  await client.query(`INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_kind,source_hash)
    VALUES($1,$2,'document',$3,'system_created','synthetic-quote-proof')`,[ref,tenant,randomUUID()])
  await client.query(`INSERT INTO public.atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,
    unit_type,label_key,label_schema_version,value_type,value_json,qualifier_schema_version,qualifiers_json,
    observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,creation_origin_kind,
    creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES($1,$2,$3,$3,'fact','chat.source_fact',3,'string','{"type":"string","value":"Synthetic quote proof"}',
    1,'{"schema_id":"empty.v1","schema_version":1,"fields":{}}',now(),$4,$4,1,'candidate',$5,$6,'internal','object_project')`,
    [unit,tenant,ref,hash,randomUUID(),randomUUID()])
  await client.query(`INSERT INTO public.atomic_unit_evidence(id,tenant_id,unit_id,evidence_object_ref_id,
    source_version,source_hash,locator_type,locator_json,evidence_role,visibility_scope,sensitivity,trust_tier,
    observed_at,canonical_address_hash,origin_operation_id,quote_text)
    VALUES($1,$2,$3,$4,'1',$5,'whole_object','{"type":"whole_object"}','supporting','tenant','internal',
      'source_explicit',now(),$5,$6,'Synthetic original sentence.')`,[evidence,tenant,unit,ref,hash,randomUUID()])
  const read = async () => (await client.query('SELECT quote_text,canonical_address_hash FROM public.atomic_unit_evidence WHERE id=$1',[evidence])).rows[0]
  assert.equal((await read()).quote_text,'Synthetic original sentence.')
  // Existing credential purge assigns whole_object even if the locator was already whole_object.
  await client.query(`UPDATE public.atomic_unit_evidence SET locator_json='{"type":"whole_object"}' WHERE id=$1`,[evidence])
  assert.equal((await read()).quote_text,null)
  await client.query('UPDATE public.atomic_unit_evidence SET quote_text=$2 WHERE id=$1',[evidence,'Synthetic original sentence.'])
  await client.query(`INSERT INTO public.atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,
    transition_type,reason_code,actor_type,transition_operation_id,effective_at)
    VALUES($1,$2,1,'active','invalidated','user_forget','TEST_QUOTE_FORGET','human_user',$3,now())`,[tenant,unit,randomUUID()])
  assert.equal((await read()).quote_text,null)
  await client.query('UPDATE public.atomic_unit_evidence SET quote_text=$2 WHERE id=$1',[evidence,'Synthetic original sentence.'])
  await client.query(`INSERT INTO public.atomic_unit_trash(tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,
    operation_id,heads_json,lifecycle_changed) VALUES($1,'00000000-0000-0000-0000-000000000000',$2,now(),$3,
      now()+interval '30 days',$4,'[]',false)`,[tenant,unit,user,randomUUID()])
  assert.equal((await read()).quote_text,null)
  await client.query('UPDATE public.atomic_unit_evidence SET quote_text=$2 WHERE id=$1',[evidence,'Synthetic original sentence.'])
  // Maintenance without ambient tenant context must still erase this authorized source only.
  await client.query("SELECT set_config('app.tenant_id','',true)")
  await client.query('UPDATE public.object_ref SET deleted_at=now() WHERE id=$1',[ref])
  assert.equal((await read()).quote_text,null)
  assert.equal((await client.query("SELECT current_setting('app.tenant_id') AS tenant")).rows[0].tenant,'')
  assert.deepEqual((await read()).canonical_address_hash,hash)
  console.log(JSON.stringify({status:'PASS',columns:columns.rows,checks:['nullable text no default','partition propagation','unchanged relfilenode','no application UPDATE grant','quote read','locator purge','forget','trash','source deletion without ambient tenant','tenant setting restored','address hash unchanged']}))
} finally {
  await client.query('ROLLBACK')
  await client.end()
}
