import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, expect, it } from 'vitest'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const migration = readFileSync(resolve(__dirname,
  '../../../../../database/migrations/V20261216203000__knowledge_read_epoch.sql'), 'utf8')
const tenant = '11111111-1111-4111-8111-111111111111'
const actor = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const workspace = '00000000-0000-0000-0000-000000000000'
// Production callers calculate these from server-verified claims with their bound key.
const digest = (value: string) => createHmac('sha256', 'isolated-proof-key').update(value).digest()
const scope = digest('authorized-view')
const request = digest('question')

const installationCatalog = `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
  pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS grants,
  (SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
  (SELECT jsonb_agg(jsonb_build_array(p.polname,p.polcmd,p.polpermissive,
    (SELECT array_agg(rolname ORDER BY rolname) FROM pg_roles WHERE oid=ANY(p.polroles)),
    pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname)
    FROM pg_policy p WHERE p.polrelid=c.oid) AS policies,
  (SELECT jsonb_agg(jsonb_build_array(k.conname,pg_get_constraintdef(k.oid,true)) ORDER BY k.conname)
    FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
    AND c.relname IN ('knowledge_read_epoch_v1','knowledge_read_request_v1','knowledge_read_order_v1')`

afterAll(() => pool.end())

it('replays the additive migration and fences every persisted page by the current view', async () => {
  const url = new URL(adminUrl)
  expect(['127.0.0.1', 'localhost', '::1']).toContain(url.hostname)
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_(run|rehearsal)_/u)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const metadata = await client.query(`SELECT relname, relrowsecurity, relforcerowsecurity,
      pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname IN
      ('knowledge_read_epoch_v1','knowledge_read_request_v1','knowledge_read_order_v1') ORDER BY relname`)
    expect(metadata.rows).toHaveLength(3)
    for (const row of metadata.rows) expect(row).toMatchObject({
      relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin',
    })
    // Fresh install is executed by test-db. Replay proves upgrading the preceding schema
    // and leaves the original installation intact through the surrounding rollback.
    await client.query(`CREATE TEMP TABLE epoch_installation_before AS ${installationCatalog}`)
    await client.query('DROP TABLE public.knowledge_read_order_v1, public.knowledge_read_request_v1, public.knowledge_read_epoch_v1')
    await client.query(migration)
    await client.query('RESET ROLE')
    const replayDifference = await client.query(`WITH after_install AS (${installationCatalog})
      SELECT count(*)::int AS differences FROM (
        (TABLE pg_temp.epoch_installation_before EXCEPT ALL SELECT * FROM after_install)
        UNION ALL
        (SELECT * FROM after_install EXCEPT ALL TABLE pg_temp.epoch_installation_before)
      ) changes`)
    expect(replayDifference.rows).toEqual([{ differences: 0 }])
    console.info('knowledge_read_epoch_catalog', JSON.stringify(replayDifference.rows[0]))
    await client.query("SELECT set_config('app.is_platform_admin','true',true)")
    await client.query(`INSERT INTO public.user_roles (tenant_id,user_id,role)
      SELECT $1,$2,'user' WHERE NOT EXISTS (SELECT FROM public.user_roles WHERE tenant_id=$1 AND user_id=$2)`, [tenant, actor])
    const source = randomUUID()
    await client.query(`INSERT INTO public.object_ref (id,tenant_id,object_type,object_id,source_hash)
      VALUES ($1,$2,'email',$1,'TEST 1.119 epoch source')`, [source, tenant])
    const epoch = randomUUID()
    await client.query(`INSERT INTO public.knowledge_read_epoch_v1
      SELECT $1,tenant_id,workspace_key,$2,'user',$3,source_revision,policy_revision,format_version,next_validity_change_at,true
      FROM public.knowledge_delivery_revision WHERE tenant_id=$4 AND workspace_key=$5`, [epoch, actor, scope, tenant, workspace])
    await client.query(`INSERT INTO public.knowledge_read_request_v1
      (epoch,request_digest,branch,phase,last_persisted_ordinal,exact_total,checked_group_counts,complete)
      VALUES ($1,$2,'main','complete',1,1,'{"ranked":1}',true)`, [epoch, request])
    await client.query(`INSERT INTO public.knowledge_read_order_v1 VALUES ($1,$2,'main',1,1,$3)`, [epoch, request, digest('version')])
    async function read(overrides: Record<string, string> = {}) {
      await client.query('SET LOCAL ROLE sara_app')
      const settings = { 'app.tenant_id': tenant, 'app.user_id': actor, 'app.tenant_role': 'user',
        'app.is_platform_admin': 'false', 'app.knowledge_scope_hash': scope.toString('hex'),
        'app.knowledge_request_hash': request.toString('hex'), ...overrides }
      for (const [key, value] of Object.entries(settings)) await client.query('SELECT set_config($1,$2,true)', [key, value])
      try {
        return (await client.query('SELECT ordinal FROM public.knowledge_read_order_v1')).rows
      } finally {
        await client.query('RESET ROLE')
        await client.query("SELECT set_config('app.is_platform_admin','true',true)")
      }
    }
    expect(await read()).toEqual([{ ordinal: '1' }])
    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.is_platform_admin','false',true)")
    const progress = await client.query(`SELECT phase,last_persisted_ordinal,exact_total,checked_group_counts,complete
      FROM public.knowledge_read_request_v1`)
    expect(progress.rows).toEqual([{ phase: 'complete', last_persisted_ordinal: '1', exact_total: '1',
      checked_group_counts: { ranked: 1 }, complete: true }])
    await client.query('RESET ROLE')
    await client.query("SELECT set_config('app.is_platform_admin','true',true)")
    for (const overrides of [
      { 'app.tenant_id': '22222222-2222-4222-8222-222222222222' },
      { 'app.user_id': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2' },
      { 'app.tenant_role': 'admin' },
      { 'app.knowledge_scope_hash': digest('different-snapshot').toString('hex') },
      { 'app.knowledge_request_hash': digest('different-question').toString('hex') },
    ]) expect(await read(overrides), JSON.stringify(overrides)).toEqual([])
    // Platform authority comes from session_user, never this spoofable legacy setting.
    expect(await read({ 'app.is_platform_admin': 'true' })).toEqual([{ ordinal: '1' }])
    await client.query('SET LOCAL SESSION AUTHORIZATION sara_platform_admin')
    try {
      expect(await read(), 'actual platform login has no tenant knowledge view').toEqual([])
    } finally {
      await client.query('RESET SESSION AUTHORIZATION')
    }
    for (const [name, statement, params] of [
      ['revoked membership', 'DELETE FROM public.user_roles WHERE tenant_id=$1 AND user_id=$2', [tenant, actor]],
      ['inactive user', 'UPDATE public.user_profiles SET is_active=false WHERE tenant_id=$1 AND user_id=$2', [tenant, actor]],
      ['role change', "UPDATE public.user_roles SET role='viewer' WHERE tenant_id=$1 AND user_id=$2", [tenant, actor]],
      ['NoAI source', 'UPDATE public.object_ref SET no_ai_usage=true WHERE id=$1', [source]],
      ['snapshot revision', 'UPDATE public.knowledge_delivery_revision SET source_revision=source_revision+1 WHERE tenant_id=$1', [tenant]],
      ['index revision', 'UPDATE public.knowledge_delivery_revision SET index_revision=index_revision+1 WHERE tenant_id=$1', [tenant]],
      ['policy revision', 'UPDATE public.knowledge_delivery_revision SET policy_revision=policy_revision+1 WHERE tenant_id=$1', [tenant]],
      ['unfinished generation', 'UPDATE public.knowledge_read_epoch_v1 SET ready=false WHERE epoch=$1', [epoch]],
      ['unfinished request', 'UPDATE public.knowledge_read_request_v1 SET complete=false WHERE epoch=$1', [epoch]],
      ['expired boundary', "UPDATE public.knowledge_read_epoch_v1 SET next_boundary=statement_timestamp()-interval '1 second' WHERE epoch=$1", [epoch]],
    ] as const) {
      await client.query('SAVEPOINT denial')
      await client.query(statement, [...params])
      const denied = await read()
      expect(denied, name).toEqual([])
      console.info('knowledge_read_epoch_probe', JSON.stringify({ case: name, rows: denied.length }))
      await client.query('ROLLBACK TO SAVEPOINT denial')
      expect(await read(), `${name} restored`).toEqual([{ ordinal: '1' }])
    }
    // Unique generation identity makes concurrent builders lose without replacing
    // the committed ready generation. An unfinished competing version stays invisible.
    await client.query('SAVEPOINT duplicate')
    await expect(client.query(`INSERT INTO public.knowledge_read_epoch_v1
      SELECT $1,tenant_id,workspace_key,actor_id,tenant_role,scope_digest,source_revision,policy_revision,format_version,next_boundary,false
      FROM public.knowledge_read_epoch_v1 WHERE epoch=$2`, [randomUUID(), epoch])).rejects.toMatchObject({ code: '23505' })
    await client.query('ROLLBACK TO SAVEPOINT duplicate')
    await client.query(`INSERT INTO public.knowledge_read_epoch_v1
      SELECT $1,tenant_id,workspace_key,actor_id,tenant_role,scope_digest,source_revision+1,policy_revision,format_version,next_boundary,false
      FROM public.knowledge_read_epoch_v1 WHERE epoch=$2`, [randomUUID(), epoch])
    expect(await read()).toEqual([{ ordinal: '1' }])
    await client.query('SET LOCAL ROLE sara_app')
    for (const relation of ['epoch', 'request', 'order']) {
      const permissions = await client.query(`SELECT
        has_table_privilege('sara_app',$1,'SELECT') AS read,
        has_table_privilege('sara_app',$1,'INSERT,UPDATE,DELETE') AS write,
        has_table_privilege('authenticated',$1,'SELECT') AS external`, [`public.knowledge_read_${relation}_v1`])
      expect(permissions.rows).toEqual([{ read: true, write: false, external: false }])
    }
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})

it('reuses knowledge plans across large and small views without reusing authorization', async () => {
  const { sql } = await import('kysely')
  const { createTestDb, createTenantContextTestDb, ensureTenant, scopedFixtureWrite } =
    await import('../../tests/heartbeat/test-fixtures')
  const { insertAtomicUnit, insertAtomicUnitAssessment, seedObjectRef } =
    await import('../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures')
  const { runWithDatabaseTenantContext } = await import('../../services/DatabaseTenantContext')
  const { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch } =
    await import('../../services/read-adapters/KnowledgeReadProjection')
  const { readRankedKnowledgePage } = await import('./knowledgeCandidateRead')
  const { readKnowledgePageBundle } = await import('./knowledgePageBundle')
  const admin = createTestDb(), db = createTenantContextTestDb()
  async function seed(size: number) {
    const tenantId = randomUUID(), userId = randomUUID(), email = userId + '@example.test'
    const identity = { tenantId, userId, tenantRole: 'admin' }
    await ensureTenant(admin, tenantId)
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())`.execute(admin)
    await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
      VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST plan reuse',${tenantId}::uuid,'admin')`.execute(admin)
    await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
      VALUES(${userId}::uuid,${tenantId}::uuid,'admin')`.execute(admin)
    const { objectRefId } = await seedObjectRef(admin, { tenantId })
    const ids = await scopedFixtureWrite(admin, tenantId, async trx => {
      const units: string[] = []
      for (let i = 0; i < size; i++) {
        const unitId = await insertAtomicUnit(trx, { tenantId, objectRefId })
        await insertAtomicUnitAssessment(trx, { tenantId, unitId })
        units.push(unitId)
      }
      return units
    })
    const view = { tenantId, userId, mode: 'chat', receiver: 'test', threadId: randomUUID(), question: 'integration',
      sourceState: 'active', model: { provider: 'test', model: 'test', dimensions: 3 } } as const
    return runWithDatabaseTenantContext(identity, async () => {
      const projection = await buildKnowledgeReadEpoch(db, view)
      projection.admitted = ids.map(id => ({
        candidate: { id, head_id: null, head_version: null },
        record: { ref: 'atomic_unit:' + id, question_version: '1', observed_at: new Date().toISOString(),
          value: 'object context integration probe', label_key: 'initiative.integration_probe', qualifiers: {} },
        sources: [], status: 'active',
      })) as typeof projection.admitted
      const epoch = await publishKnowledgeReadEpoch(db, projection)
      expect(epoch).toBeTruthy()
      return { identity, view: { ...view, epoch: epoch! }, ids }
    })
  }
  try {
    const large = await seed(513), small = await seed(1)
    await db.transaction().execute(async trx => {
      const mode = async () => (await sql<{ mode: string }>`SELECT current_setting('plan_cache_mode') AS mode`
        .execute(trx)).rows[0]!.mode
      for (const current of [large, small, large, small]) {
        const { identity, view, ids } = current
        const other = current === large ? small : large
        await runWithDatabaseTenantContext(identity, async () => {
          await sql`SET LOCAL plan_cache_mode = force_generic_plan`.execute(trx)
          const page = await readRankedKnowledgePage(trx, view, { question: view.question,
            actions: ids.map((id, rank) => ({ id, rank })) }, undefined, { size: ids.length })
          expect(page.rows.map(row => row.id)).toEqual(ids)
          expect(await mode()).toBe('force_generic_plan')
          await sql`SET LOCAL plan_cache_mode = force_custom_plan`.execute(trx)
          const load = () => readKnowledgePageBundle(trx, view, page.rows)
          expect((await load()).rows.map(row => row.id)).toEqual(ids)
          for (const denied of [other.identity, { ...identity, userId: other.identity.userId }]) {
            await runWithDatabaseTenantContext(denied, async () => {
              await expect(load()).rejects.toThrow('KNOWLEDGE_ORDER_INCOMPLETE')
              expect((await sql`SELECT ordinal FROM public.knowledge_read_order_v1`.execute(trx)).rows).toEqual([])
              expect(await mode()).toBe('force_custom_plan')
            })
          }
          expect(await mode()).toBe('force_custom_plan')
        })
      }
      const plans = await sql<{ name: string; generic_plans: string; custom_plans: string }>`
        SELECT name,generic_plans,custom_plans FROM pg_prepared_statements WHERE name LIKE 'knowledge_%'`.execute(trx)
      const matching = (shape: string) => plans.rows.filter(row => row.name.startsWith(shape + '_'))
      expect(matching('knowledge_bundle_v1')).toEqual([expect.objectContaining({ generic_plans: '12', custom_plans: '0' })])
      for (const shape of ['knowledge_correction_v1', 'knowledge_chat_rank_v1']) {
        expect(matching(shape)).toEqual([expect.objectContaining({ generic_plans: '0', custom_plans: shape === 'knowledge_correction_v1' ? '4' : '2' })])
      }
    })
  } finally {
    await Promise.all([db.destroy(), admin.destroy()])
  }
})

it('The bundle adds exactly the dev.issue units of a root issue id, never to another actor', async () => {
  const { sql } = await import('kysely')
  const { createTestDb, createTenantContextTestDb, ensureTenant, scopedFixtureWrite } =
    await import('../../tests/heartbeat/test-fixtures')
  const { insertAtomicUnit, insertAtomicUnitAssessment, seedObjectRef } =
    await import('../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures')
  const { runWithDatabaseTenantContext } = await import('../../services/DatabaseTenantContext')
  const { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch } =
    await import('../../services/read-adapters/KnowledgeReadProjection')
  const { readRankedKnowledgePage } = await import('./knowledgeCandidateRead')
  const { readKnowledgePageBundle } = await import('./knowledgePageBundle')
  const admin = createTestDb(), db = createTenantContextTestDb()
  async function seed(units: { labelKey: string; qualifiers: Record<string, unknown> }[]) {
    const tenantId = randomUUID(), userId = randomUUID(), email = userId + '@example.test'
    const identity = { tenantId, userId, tenantRole: 'admin' }
    await ensureTenant(admin, tenantId)
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())`.execute(admin)
    await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
      VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST issue bundle',${tenantId}::uuid,'admin')`.execute(admin)
    await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
      VALUES(${userId}::uuid,${tenantId}::uuid,'admin')`.execute(admin)
    const { objectRefId } = await seedObjectRef(admin, { tenantId })
    const ids = await scopedFixtureWrite(admin, tenantId, async trx => {
      const created: string[] = []
      for (const unit of units) {
        const unitId = await insertAtomicUnit(trx, { tenantId, objectRefId, ...unit })
        await insertAtomicUnitAssessment(trx, { tenantId, unitId })
        created.push(unitId)
      }
      return created
    })
    const view = { tenantId, userId, mode: 'chat', receiver: 'test', threadId: randomUUID(), question: 'integration',
      sourceState: 'active', model: { provider: 'test', model: 'test', dimensions: 3 } } as const
    return runWithDatabaseTenantContext(identity, async () => {
      const projection = await buildKnowledgeReadEpoch(db, view)
      projection.admitted = ids.map((id, index) => ({
        candidate: { id, head_id: null, head_version: null },
        record: { ref: 'atomic_unit:' + id, question_version: '1', observed_at: new Date().toISOString(),
          value: 'issue bundle probe', label_key: units[index]!.labelKey, qualifiers: units[index]!.qualifiers },
        sources: [], status: 'active',
      })) as typeof projection.admitted
      const epoch = await publishKnowledgeReadEpoch(db, projection)
      expect(epoch).toBeTruthy()
      return { identity, view: { ...view, epoch: epoch! }, ids }
    })
  }
  const fields = (issue?: string) => ({ fields: issue ? { kind: 'issue', issue_id: issue } : { kind: 'issue' } })
  try {
    const owner = await seed([
      { labelKey: 'dev.finding', qualifiers: fields('evt_root') },
      { labelKey: 'dev.issue', qualifiers: fields('evt_root') },
      { labelKey: 'dev.issue', qualifiers: fields('evt_other') },
      { labelKey: 'dev.issue', qualifiers: fields() },
    ])
    const other = await seed([{ labelKey: 'dev.issue', qualifiers: fields('evt_root') }])
    const [root, match] = owner.ids
    await db.transaction().execute(async trx => {
      await runWithDatabaseTenantContext(owner.identity, async () => {
        const page = await readRankedKnowledgePage(trx, owner.view, { question: owner.view.question,
          actions: [{ id: root!, rank: 0 }] }, undefined, { size: 1 })
        expect(page.rows.map(row => row.id)).toEqual([root])
        for (const plan of ['force_custom_plan', 'force_generic_plan']) {
          await sql`SELECT set_config('plan_cache_mode', ${plan}, true)`.execute(trx)
          const bundle = await readKnowledgePageBundle(trx, owner.view, page.rows)
          expect(bundle.rows.map(row => row.id)).toEqual([root, match])
        }
        for (const denied of [other.identity, { ...owner.identity, userId: other.identity.userId }]) {
          await runWithDatabaseTenantContext(denied, async () => {
            await expect(readKnowledgePageBundle(trx, owner.view, page.rows)).rejects.toThrow('KNOWLEDGE_ORDER_INCOMPLETE')
          })
        }
      })
    })
  } finally {
    await Promise.all([db.destroy(), admin.destroy()])
  }
})
