import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

// Executed on the isolated Fresh Schema V1 database. An outer transaction
// leaves no fixture rows behind, including when an assertion fails.
async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const client = new pg.Client({ connectionString: target.url })
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const boardId = randomUUID()
  const actorId = randomUUID()
  const person = Object.fromEntries(
    ['active', 'deleted', 'merged', 'target', 'foreign', 'deleted_ref'].map((name) => [
      name,
      randomUUID(),
    ])
  ) as Record<string, string>
  const refs: Record<string, string> = {}

  const expectMembership = async (name: string, allowed: boolean): Promise<void> => {
    await client.query('SAVEPOINT membership_case')
    try {
      await client.query(
        `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
         VALUES ($1, $2, $3)`,
        [tenantA, boardId, refs[name]]
      )
      assert.equal(allowed, true, `${name} unexpectedly admitted`)
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT membership_case')
      assert.equal(allowed, false, `${name} unexpectedly rejected: ${String(error)}`)
      assert.equal((error as { code?: string }).code, '23514', `${name} SQLSTATE`)
    } finally {
      await client.query('RELEASE SAVEPOINT membership_case')
    }
  }

  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)`, [
      tenantA,
      `train11-a-${tenantA}`,
      tenantB,
      `train11-b-${tenantB}`,
    ])
    await client.query(
      `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
       VALUES ($1, $2, 'Train 11 Contact membership', 'none')`,
      [boardId, tenantA]
    )

    for (const [name, id] of Object.entries(person)) {
      await client.query(
        `INSERT INTO public.person (id, tenant_id, first_name, last_name)
         VALUES ($1, $2, $3, 'Smoke')`,
        [id, name === 'foreign' ? tenantB : tenantA, name]
      )
    }
    await client.query(
      `UPDATE public.person
       SET deleted_at = now(), deleted_by = $2, purge_at = now() + interval '720 hours'
       WHERE id = $1`,
      [person.deleted, actorId]
    )
    const operationId = randomUUID()
    await client.query(
      `INSERT INTO public.contact_merge_operation
         (id, tenant_id, actor_id, request_key, request_hash, result)
       VALUES ($1, $2, $3, 'train11', 'train11', '{}'::jsonb)`,
      [operationId, tenantA, actorId]
    )
    await client.query(
      `INSERT INTO public.contact_merge_redirect
         (tenant_id, source_id, target_id, operation_id, source_version, target_version)
       VALUES ($1, $2, $3, $4, 1, 1)`,
      [tenantA, person.merged, person.target, operationId]
    )

    for (const name of [
      'active',
      'deleted',
      'merged',
      'target',
      'foreign',
      'foreign_ref',
      'missing',
      'deleted_ref',
      'task',
    ]) {
      refs[name] = randomUUID()
      await client.query(
        `INSERT INTO public.object_ref
           (id, tenant_id, object_type, object_id, source_kind, source_hash, deleted_at)
         VALUES ($1, $2, $3, $4, 'system_created', $5, $6)`,
        [
          refs[name],
          name === 'foreign_ref' ? tenantB : tenantA,
          name === 'task' ? 'task' : 'contact',
          person[name === 'foreign_ref' ? 'foreign' : name] ?? randomUUID(),
          `train11-${name}-${tenantA}`,
          name === 'deleted_ref' ? new Date() : null,
        ]
      )
    }
    const customTypeId = randomUUID()
    refs.custom_entity_record = randomUUID()
    await client.query(
      `INSERT INTO public.entity_type_definition
         (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type)
       VALUES ($1, $2, 'train11_fixture', 'Fixture', 'Fixtures', 'custom', 'generic_record')`,
      [customTypeId, tenantA]
    )
    await client.query(
      `INSERT INTO public.object_ref
         (id, tenant_id, object_type, object_id, source_kind, source_hash, entity_type_definition_id)
       VALUES ($1, $2, 'custom_entity_record', $3, 'system_created', 'train11-custom', $4)`,
      [refs.custom_entity_record, tenantA, randomUUID(), customTypeId]
    )

    // The same invoker and tenant context used by Core must see the person and
    // redirect policies; an admin-only test would miss an RLS regression.
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA])
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [actorId])
    await client.query(`SELECT set_config('app.tenant_role', 'admin', true)`)
    const identity = await client.query<{ current_user: string }>('SELECT current_user')
    assert.equal(identity.rows[0]?.current_user, 'sara_app')

    await expectMembership('active', true)
    await expectMembership('target', true)
    await expectMembership('task', true)
    await expectMembership('custom_entity_record', true)
    await expectMembership('deleted', false)
    await expectMembership('merged', false)
    await expectMembership('foreign', false)
    await expectMembership('foreign_ref', false)
    await expectMembership('missing', false)
    await expectMembership('deleted_ref', false)
    process.stdout.write('Schema V1 Contact membership validator smoke passed.\n')
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
    await client.end()
  }
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
