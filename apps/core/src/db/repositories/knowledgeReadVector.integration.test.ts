import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const migration = readFileSync(resolve(__dirname,
  '../../../../../database/migrations/V20261218170000__knowledge_read_vector.sql'), 'utf8')
const tenant = '11111111-1111-4111-8111-111111111111'
const actor = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const workspace = '00000000-0000-0000-0000-000000000000'
const digest = (value: string) => createHmac('sha256', 'isolated-proof-key').update(value).digest()
const scope = digest('authorized-view')

afterAll(() => pool.end())

function vectorLiteral(seed: number): string {
  const dims = Array.from({ length: 8 }, (_, i) => ((seed * 31 + i * 7) % 100) / 100)
  return `[${dims.join(',')}]`
}

describe('knowledge_read_vector_v1', () => {
  it('stores vectors through publish and enforces RLS', async () => {
    const url = new URL(adminUrl)
    expect(['127.0.0.1', 'localhost', '::1']).toContain(url.hostname)
    expect(url.port).toBe('25432')
    expect(url.pathname).toMatch(/^\/sara_test_(run|rehearsal)_/u)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(migration)
      await client.query('RESET ROLE')

      const meta = await client.query(`SELECT relrowsecurity, relforcerowsecurity,
        pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname='knowledge_read_vector_v1'`)
      expect(meta.rows).toHaveLength(1)
      expect(meta.rows[0]).toMatchObject({
        relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin',
      })

      await client.query("SELECT set_config('app.is_platform_admin','true',true)")
      await client.query(`INSERT INTO public.user_roles (tenant_id,user_id,role)
        SELECT $1,$2,'user' WHERE NOT EXISTS (SELECT FROM public.user_roles WHERE tenant_id=$1 AND user_id=$2)`, [tenant, actor])

      const epoch = randomUUID()
      await client.query(`INSERT INTO public.knowledge_read_epoch_v1
        SELECT $1,tenant_id,workspace_key,$2,'user',$3,source_revision,policy_revision,format_version,next_validity_change_at,true
        FROM public.knowledge_delivery_revision WHERE tenant_id=$4 AND workspace_key=$5`, [epoch, actor, scope, tenant, workspace])

      const unit1 = randomUUID()
      const unit2 = randomUUID()
      const embedding1 = randomUUID()
      const embedding2 = randomUUID()

      await client.query(`SET LOCAL ROLE sara_migration_admin`)
      await client.query(`INSERT INTO public.knowledge_read_vector_v1 (epoch,unit_id,embedding_id,object_type,embedding)
        VALUES ($1,$2,$3,'email',$4),($1,$5,$6,'email',$7)`,
        [epoch, unit1, embedding1, vectorLiteral(1), unit2, embedding2, vectorLiteral(2)])

      await client.query('RESET ROLE')
      await client.query(`SELECT set_config('app.tenant_id','${tenant}',true)`)
      await client.query(`SELECT set_config('app.knowledge_scope_hash',encode($1,'hex'),true)`, [scope])

      const readyRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_vector_v1
        WHERE epoch=$1`, [epoch])
      expect(readyRows.rows[0].n).toBe(2)

      const foreignTenant = '22222222-2222-4222-8222-222222222222'
      await client.query(`SELECT set_config('app.tenant_id','${foreignTenant}',true)`)
      const foreignRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_vector_v1
        WHERE epoch=$1`, [epoch])
      expect(foreignRows.rows[0].n).toBe(0)

      await client.query('RESET ROLE')
      await client.query(`SELECT set_config('app.tenant_id','${tenant}',true)`)
      const unreadyEpoch = randomUUID()
      const unreadyRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_vector_v1
        WHERE epoch=$1`, [unreadyEpoch])
      expect(unreadyRows.rows[0].n).toBe(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('copies vectors on start and deletes on refresh', async () => {
    const url = new URL(adminUrl)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(migration)
      await client.query('RESET ROLE')
      await client.query("SELECT set_config('app.is_platform_admin','true',true)")
      await client.query(`INSERT INTO public.user_roles (tenant_id,user_id,role)
        SELECT $1,$2,'user' WHERE NOT EXISTS (SELECT FROM public.user_roles WHERE tenant_id=$1 AND user_id=$2)`, [tenant, actor])

      const priorEpoch = randomUUID()
      const newEpoch = randomUUID()
      await client.query(`INSERT INTO public.knowledge_read_epoch_v1
        SELECT $1,tenant_id,workspace_key,$2,'user',$3,source_revision,policy_revision,format_version,next_validity_change_at,true
        FROM public.knowledge_delivery_revision WHERE tenant_id=$4 AND workspace_key=$5`, [priorEpoch, actor, scope, tenant, workspace])
      await client.query(`INSERT INTO public.knowledge_read_epoch_v1
        SELECT $1,tenant_id,workspace_key,$2,'user',$3,source_revision,policy_revision,format_version,next_validity_change_at,false
        FROM public.knowledge_delivery_revision WHERE tenant_id=$4 AND workspace_key=$5`, [newEpoch, actor, scope, tenant, workspace])

      const unit1 = randomUUID()
      const unit2 = randomUUID()
      await client.query(`SET LOCAL ROLE sara_migration_admin`)
      await client.query(`INSERT INTO public.knowledge_read_vector_v1 (epoch,unit_id,embedding_id,object_type,embedding)
        VALUES ($1,$2,$3,'email',$4),($1,$5,$6,'email',$7)`,
        [priorEpoch, unit1, randomUUID(), vectorLiteral(1), unit2, randomUUID(), vectorLiteral(2)])

      await client.query('RESET ROLE')
      await client.query(`SELECT set_config('app.tenant_id','${tenant}',true)`)
      await client.query(`SELECT set_config('app.knowledge_scope_hash',encode($1,'hex'),true)`, [scope])

      const startResult = await client.query(`SELECT public.publish_knowledge_read_epoch(
        $1::uuid, (SELECT source_revision FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT policy_revision FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT format_version FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT next_boundary FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        'start', $2::jsonb) AS result`, [newEpoch, JSON.stringify({ previous: priorEpoch, keys: [] })])
      expect(startResult.rows[0].result).not.toBeNull()

      const copiedRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_vector_v1
        WHERE epoch=$1`, [newEpoch])
      expect(copiedRows.rows[0].n).toBe(2)

      await client.query(`SELECT public.publish_knowledge_read_epoch(
        $1::uuid, (SELECT source_revision FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT policy_revision FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT format_version FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        (SELECT next_boundary FROM public.knowledge_read_epoch_v1 WHERE epoch=$1),
        'refresh', $2::jsonb) AS result`, [newEpoch, JSON.stringify({ keys: [unit1] })])

      const afterRefresh = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_vector_v1
        WHERE epoch=$1`, [newEpoch])
      expect(afterRefresh.rows[0].n).toBe(1)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
