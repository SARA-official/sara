import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

function runtimeUrl(adminUrl: string, tenantId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const hatA = randomUUID()
  const hatB = randomUUID()
  const agentA = randomUUID()
  const agentB = randomUUID()
  const taskA = randomUUID()
  const taskB = randomUUID()
  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const runtimeA = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantA), max: 1 })
  const runtimeB = new pg.Pool({ connectionString: runtimeUrl(target.url, tenantB), max: 1 })

  try {
    const shape = await admin.query<{
      owner: string
      rls: boolean
      force_rls: boolean
    }>(`
      SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
             relrowsecurity AS rls,
             relforcerowsecurity AS force_rls
      FROM pg_catalog.pg_class
      WHERE oid = 'public.task_responsibility_mandate'::regclass
    `)
    assert.deepEqual(shape.rows, [{ owner: 'sara_migration_admin', rls: true, force_rls: true }])

    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)', [
      tenantA,
      `Responsibility A ${tenantA}`,
      tenantB,
      `Responsibility B ${tenantB}`,
    ])
    await admin.query(
      'INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3), ($4, $5, $6)',
      [hatA, tenantA, 'Responsibility A', hatB, tenantB, 'Responsibility B']
    )
    await admin.query(
      `INSERT INTO public.agent
         (id, tenant_id, name, display_name, agent_key, role)
       VALUES ($1, $2, 'Employee A', 'Employee A', $3, 'project'),
              ($4, $5, 'Employee B', 'Employee B', $6, 'project')`,
      [agentA, tenantA, `responsibility-a-${agentA}`, agentB, tenantB, `responsibility-b-${agentB}`]
    )
    await admin.query(
      `INSERT INTO public.task (id, tenant_id, hat_id, title)
       VALUES ($1, $2, $3, 'Responsibility A'), ($4, $5, $6, 'Responsibility B')`,
      [taskA, tenantA, hatA, taskB, tenantB, hatB]
    )

    const create = `INSERT INTO public.task_responsibility_mandate
      (tenant_id, task_id, responsibility_ref, responsible_employee_id)
      VALUES ($1, $2, $3, $4) RETURNING mandate_version`
    assert.deepEqual(
      (await runtimeA.query(create, [tenantA, taskA, `responsibility:${taskA}`, agentA])).rows,
      [{ mandate_version: '1' }]
    )
    assert.deepEqual(
      (await runtimeB.query(create, [tenantB, taskB, `responsibility:${taskB}`, agentB])).rows,
      [{ mandate_version: '1' }]
    )

    assert.equal(
      (
        await runtimeA.query(
          'SELECT task_id FROM public.task_responsibility_mandate ORDER BY task_id'
        )
      ).rowCount,
      1,
      'A sees only its own mandate'
    )
    assert.equal(
      (
        await runtimeA.query(
          'UPDATE public.task_responsibility_mandate SET mandate_version = 2 WHERE tenant_id = $1 AND task_id = $2',
          [tenantB, taskB]
        )
      ).rowCount,
      0,
      'A cannot update B'
    )
    await assert.rejects(
      runtimeA.query(create, [tenantB, randomUUID(), `responsibility:${randomUUID()}`, agentB]),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === '42501',
      'A cannot insert into B'
    )
    await assert.rejects(
      runtimeA.query(create, [tenantA, taskB, `responsibility:${randomUUID()}`, agentA]),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === '23503',
      'same-tenant task FK refuses B task under A tenant'
    )

    const advance = await runtimeA.query<{ mandate_version: string }>(
      `UPDATE public.task_responsibility_mandate
       SET mandate_version = $3
       WHERE tenant_id = $1 AND task_id = $2 AND mandate_version = $4
       RETURNING mandate_version`,
      [tenantA, taskA, 2, 1]
    )
    assert.deepEqual(advance.rows, [{ mandate_version: '2' }])
    const stale = await runtimeA.query(
      `UPDATE public.task_responsibility_mandate
       SET mandate_version = 2
       WHERE tenant_id = $1 AND task_id = $2 AND mandate_version = 1`,
      [tenantA, taskA]
    )
    assert.equal(stale.rowCount, 0, 'stale OCC update cannot mutate the current mandate')
    await assert.rejects(
      runtimeA.query(
        `UPDATE public.task_responsibility_mandate
         SET responsibility_ref = $3, mandate_version = 3
         WHERE tenant_id = $1 AND task_id = $2`,
        [tenantA, taskA, `responsibility:${randomUUID()}`]
      ),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === '23514',
      'identity remains immutable'
    )
    await assert.rejects(
      runtimeA.query('DELETE FROM public.task_responsibility_mandate WHERE tenant_id = $1', [
        tenantA,
      ]),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === '42501',
      'runtime has no delete grant'
    )
    await admin.query('DELETE FROM public.agent WHERE id = $1', [agentB])
    assert.equal(
      (await runtimeB.query('SELECT task_id FROM public.task_responsibility_mandate')).rowCount,
      0,
      'agent hard deletion removes an orphaned mandate'
    )
    await admin.query('DELETE FROM public.task WHERE id = $1', [taskA])
    assert.equal(
      (await runtimeA.query('SELECT task_id FROM public.task_responsibility_mandate')).rowCount,
      0,
      'task hard deletion removes its mandate'
    )
    process.stdout.write(
      'task responsibility mandate: tenant allow/deny, FK, OCC, ACL and cleanup passed\n'
    )
  } finally {
    await Promise.allSettled([runtimeA.end(), runtimeB.end(), admin.end()])
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
