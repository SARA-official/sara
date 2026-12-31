/** Narrow migration apply probe for 10.20; isolated Schema V1 database only.
 * pnpm test-db run --mode schema-v1 --timeout 300 -- pnpm exec tsx scripts/test-db/prove-email-stored-state.ts
 * No live target, tenant data, provider calls, or integration suite.
 */
import assert from 'node:assert/strict'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'
const target = await resolveProofTarget()
assert.equal(target.disposable, true)
const c = new pg.Client({connectionString:target.url})
await c.connect()
try {
  const t = await c.query(`SELECT t.tgname,p.prosecdef,pg_get_userbyid(p.proowner) AS owner
    FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid='public.email_message'::regclass
      AND t.tgname='email_message_refresh_stored_state_v1' AND NOT t.tgisinternal`)
  assert.equal(t.rowCount,1)
  assert.equal(t.rows[0].prosecdef,false)
  assert.equal(t.rows[0].owner,'sara_migration_admin')
  await c.query('BEGIN')
  await c.query(`CREATE TEMP TABLE state_probe(message_kind text,provider_state text,
    deleted_at timestamptz,flags jsonb,raw jsonb,folder_role text,direction text)`)
  await c.query(`CREATE TRIGGER state_probe_refresh BEFORE UPDATE OF provider_state,deleted_at,flags,raw,folder_role,message_kind
    ON state_probe FOR EACH ROW EXECUTE FUNCTION public.email_message_refresh_stored_state_v1()`)
  const cases = [
    ['raw trash',{labelIds:['TRASH']}, {}, 'received','active','deleted'],
    ['raw IMAP deleted',{flags:['\\Deleted']}, {}, 'received','active','deleted'],
    ['native deleted',{}, {deleted:true}, 'received','active','deleted'],
    ['draft',{}, {}, 'draft','active','draft'],
    ['ordinary',{}, {}, 'received','active','active'],
    ['sticky tombstone',{}, {}, 'received','deleted','deleted'],
  ] as const
  for(const [name,raw,flags,kind,state,expected] of cases){
    await c.query('TRUNCATE state_probe')
    await c.query(`INSERT INTO state_probe VALUES($1,$2,NULL,'{}','{}','other','inbound')`,[kind,state])
    const r=await c.query(`UPDATE state_probe SET raw=$1::jsonb,flags=$2::jsonb RETURNING provider_state,message_kind,direction`,[JSON.stringify(raw),JSON.stringify(flags)])
    assert.equal(r.rows[0].provider_state,expected,name)
    assert.equal(r.rows[0].message_kind,kind,name)
    assert.equal(r.rows[0].direction,'inbound',name+' must not perform direction backfill')
    const again=await c.query('UPDATE state_probe SET flags=flags RETURNING provider_state')
    assert.equal(again.rows[0].provider_state,expected,name+' is idempotent')
  }
  await c.query('ROLLBACK')
  console.log(JSON.stringify({migration_applied:true,security_invoker:true,owner:'sara_migration_admin',update_cases:cases.length,content_direction_unchanged:true}))
} finally {await c.end()}
