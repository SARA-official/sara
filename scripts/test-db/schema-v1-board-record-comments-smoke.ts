import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

function runtimeUrl(adminUrl: string, tenantId: string, userId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.user_id=${userId} -c app.tenant_role=admin -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userA = randomUUID()
  const userB = randomUUID()
  const hatA = randomUUID()
  const hatB = randomUUID()
  const agentA = randomUUID()
  const agentB = randomUUID()
  const taskA = randomUUID()
  const taskB = randomUUID()
  const typeA = randomUUID()
  const typeB = randomUUID()
  const recordA = randomUUID()
  const recordB = randomUUID()
  const taskCommentA = randomUUID()
  const recordCommentA = randomUUID()
  const taskCommentB = randomUUID()
  const recordCommentB = randomUUID()
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantA, userA), max: 1 })
  const runtimeB = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantB, userB), max: 1 })

  try {
    const schema = await admin.query<{
      custom_record_id_type: string
      custom_record_id_not_null: boolean
      task_id_not_null: boolean
      owner: string
      rls: boolean
      force_rls: boolean
      exact_parent_check: boolean
      tenant_record_fk: boolean
      lookup_index: boolean
    }>(`
      SELECT pg_catalog.format_type(custom_record.atttypid, custom_record.atttypmod) AS custom_record_id_type,
             custom_record.attnotnull AS custom_record_id_not_null,
             task_id.attnotnull AS task_id_not_null,
             pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
             relation.relrowsecurity AS rls,
             relation.relforcerowsecurity AS force_rls,
             EXISTS (
               SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
               WHERE constraint_record.conrelid = relation.oid
                 AND constraint_record.conname = 'task_comment_exactly_one_parent'
                 AND constraint_record.contype = 'c'
                 AND constraint_record.convalidated
             ) AS exact_parent_check,
             EXISTS (
               SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
               WHERE constraint_record.conrelid = relation.oid
                 AND constraint_record.conname = 'task_comment_custom_record_tenant_id_fkey'
                 AND constraint_record.contype = 'f'
                 AND constraint_record.convalidated
             ) AS tenant_record_fk,
             EXISTS (
               SELECT 1 FROM pg_catalog.pg_index AS index_record
               WHERE index_record.indexrelid = 'public.idx_task_comment_tenant_custom_record_created'::regclass
                 AND index_record.indisvalid
             ) AS lookup_index
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_attribute AS custom_record
        ON custom_record.attrelid = relation.oid
       AND custom_record.attname = 'custom_record_id'
       AND NOT custom_record.attisdropped
      JOIN pg_catalog.pg_attribute AS task_id
        ON task_id.attrelid = relation.oid
       AND task_id.attname = 'task_id'
       AND NOT task_id.attisdropped
      WHERE relation.oid = 'public.task_comment'::regclass
        AND relation.relkind = 'r'
    `)
    assert.deepEqual(schema.rows, [
      {
        custom_record_id_type: 'uuid',
        custom_record_id_not_null: false,
        task_id_not_null: false,
        owner: 'sara_migration_admin',
        rls: true,
        force_rls: true,
        exact_parent_check: true,
        tenant_record_fk: true,
        lookup_index: true,
      },
    ])

    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
      tenantA,
      `board-comments-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `board-comments-b-${tenantB.slice(0, 8)}`,
    ])
    await admin.query(
      'INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3), ($4, $5, $6)',
      [
        hatA,
        tenantA,
        `Board comments A ${tenantA.slice(0, 8)}`,
        hatB,
        tenantB,
        `Board comments B ${tenantB.slice(0, 8)}`,
      ]
    )
    await admin.query(
      `INSERT INTO public.agent (id, tenant_id, name, display_name, agent_key, role)
       VALUES ($1, $2, 'Comments A', 'Comments A', $3, 'project'),
              ($4, $5, 'Comments B', 'Comments B', $6, 'project')`,
      [agentA, tenantA, `board-comments-a-${agentA}`, agentB, tenantB, `board-comments-b-${agentB}`]
    )
    await admin.query(
      `INSERT INTO public.task (id, tenant_id, hat_id, title)
       VALUES ($1, $2, $3, 'Task comments A'), ($4, $5, $6, 'Task comments B')`,
      [taskA, tenantA, hatA, taskB, tenantB, hatB]
    )
    await admin.query(
      `INSERT INTO public.entity_type_definition
         (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type)
       VALUES
         ($1, $2, 'comments_smoke', 'Comment smoke', 'Comment smokes', 'custom', 'generic_record'),
         ($3, $4, 'comments_smoke', 'Comment smoke', 'Comment smokes', 'custom', 'generic_record')`,
      [typeA, tenantA, typeB, tenantB]
    )
    await admin.query(
      `INSERT INTO public.custom_entity_record
         (id, tenant_id, entity_type_id, title, created_by_type)
       VALUES ($1, $2, $3, 'Record A', 'system'), ($4, $5, $6, 'Record B', 'system')`,
      [recordA, tenantA, typeA, recordB, tenantB, typeB]
    )

    const taskCommentInsert = `INSERT INTO public.task_comment
      (id, task_id, tenant_id, body, author_agent_id)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, task_id, custom_record_id, body`
    const recordCommentInsert = `INSERT INTO public.task_comment
      (id, custom_record_id, tenant_id, body, author_agent_id)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, task_id, custom_record_id, body`

    assert.deepEqual(
      (
        await runtimeA.query(taskCommentInsert, [
          taskCommentA,
          taskA,
          tenantA,
          'Task comment round trip',
          agentA,
        ])
      ).rows,
      [
        {
          id: taskCommentA,
          task_id: taskA,
          custom_record_id: null,
          body: 'Task comment round trip',
        },
      ]
    )
    assert.deepEqual(
      (
        await runtimeA.query(recordCommentInsert, [
          recordCommentA,
          recordA,
          tenantA,
          'Custom record comment',
          agentA,
        ])
      ).rows,
      [
        {
          id: recordCommentA,
          task_id: null,
          custom_record_id: recordA,
          body: 'Custom record comment',
        },
      ]
    )
    await runtimeB.query(taskCommentInsert, [
      taskCommentB,
      taskB,
      tenantB,
      'Tenant B task comment',
      agentB,
    ])
    await runtimeB.query(recordCommentInsert, [
      recordCommentB,
      recordB,
      tenantB,
      'Tenant B record comment',
      agentB,
    ])

    assert.deepEqual(
      (
        await runtimeA.query(
          `SELECT id, task_id, custom_record_id, body
           FROM public.task_comment
           WHERE id = ANY($1::uuid[])
           ORDER BY body`,
          [[taskCommentA, recordCommentA]]
        )
      ).rows,
      [
        {
          id: recordCommentA,
          task_id: null,
          custom_record_id: recordA,
          body: 'Custom record comment',
        },
        {
          id: taskCommentA,
          task_id: taskA,
          custom_record_id: null,
          body: 'Task comment round trip',
        },
      ]
    )
    assert.deepEqual(
      (
        await runtimeA.query(
          'SELECT id FROM public.task_comment WHERE id = ANY($1::uuid[]) ORDER BY id',
          [[taskCommentB, recordCommentB]]
        )
      ).rows,
      [],
      'Tenant A cannot read Task or custom-record comments owned by tenant B'
    )

    await assert.rejects(
      runtimeA.query(recordCommentInsert, [
        randomUUID(),
        recordB,
        tenantA,
        'Cross-tenant custom record comment',
        agentA,
      ]),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === '23503',
      'composite tenant/record foreign key rejects a comment bound to another tenant record'
    )
  } finally {
    await Promise.allSettled([runtimeA.end(), runtimeB.end()])
    try {
      await admin.query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [tenantA, tenantB])
    } finally {
      await admin.end()
    }
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
