import pg from 'pg'
import { expect } from 'vitest'

import { BOARD_CORE_REHEARSAL_FIXTURE_IDS as ids } from './board-core-rehearsal-fixture'

const OWN_SCOPE_ID = '19000000-0000-4000-8000-000000000001'
const CROSS_SCOPE_ID = '19000000-0000-4000-8000-000000000002'
const CROSS_BOARD_SCOPE_ID = '19000000-0000-4000-8000-000000000003'
const CROSS_BOARD_ID = '19000000-0000-4000-8000-000000000004'

export interface BoardCoreTenantIsolationReport {
  restricted_role: 'sara_app'
  tenant_a_board_count: number
  tenant_b_board_count: number
  tenant_a_scope_count: number
  tenant_b_scope_count: number
  no_context_board_count: 0
  no_context_scope_count: 0
  own_scope_write_verified: true
  cross_tenant_board_write_rejected: true
  cross_tenant_scope_read_hidden: true
  cross_tenant_scope_write_rejected: true
  cross_tenant_reference_rejected: true
}

async function setTenantContext(client: pg.Client, tenantId: string | null): Promise<void> {
  await client.query(
    `
      SELECT
        set_config('app.tenant_id', $1, false),
        set_config('app.user_id', $2, false),
        set_config('app.tenant_role', 'admin', false),
        set_config('app.is_platform_admin', 'false', false)
    `,
    [tenantId ?? '', '19000000-0000-4000-8000-000000000005']
  )
}

async function countRows(client: pg.Client, table: 'task_board' | 'board_scope'): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM public.${table}`
  )
  return result.rows[0]?.count ?? -1
}

async function expectPgFailure(
  expectedCodes: readonly string[],
  action: () => Promise<unknown>
): Promise<void> {
  let failure: unknown
  try {
    await action()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({
    code: expect.stringMatching(new RegExp(expectedCodes.join('|'))),
  })
}

export async function rehearseBoardCoreTenantIsolation(
  appDatabaseUrl: string
): Promise<BoardCoreTenantIsolationReport> {
  const client = new pg.Client({
    connectionString: appDatabaseUrl,
    statement_timeout: 30_000,
    query_timeout: 35_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
  })
  await client.connect()

  try {
    const identity = await client.query<{ current_user: string }>(
      'SELECT current_user::text AS current_user'
    )
    expect(identity.rows).toEqual([{ current_user: 'sara_app' }])

    await setTenantContext(client, ids.tenantA)
    const tenantABoards = await countRows(client, 'task_board')
    const tenantAScopes = await countRows(client, 'board_scope')
    expect(tenantABoards).toBe(4)
    expect(tenantAScopes).toBe(2)
    const hiddenTenantBBoard = await client.query(
      'SELECT id FROM public.task_board WHERE id = $1::uuid',
      [ids.boardBInitiative]
    )
    const hiddenTenantBScope = await client.query(
      'SELECT id FROM public.board_scope WHERE tenant_id = $1::uuid',
      [ids.tenantB]
    )
    expect(hiddenTenantBBoard.rowCount).toBe(0)
    expect(hiddenTenantBScope.rowCount).toBe(0)

    await expectPgFailure(['42501'], () =>
      client.query(
        `
          INSERT INTO public.task_board (
            id, tenant_id, name, owner_type, initiative_id, goal_id, hat_id
          ) VALUES ($1::uuid, $2::uuid, 'Cross-tenant Board', 'none', NULL, NULL, NULL)
        `,
        [CROSS_BOARD_ID, ids.tenantB]
      )
    )

    const crossTenantScopeUpdate = await client.query(
      `
        UPDATE public.board_scope
        SET sort_order = sort_order + 100
        WHERE tenant_id = $1::uuid
        RETURNING id
      `,
      [ids.tenantB]
    )
    expect(crossTenantScopeUpdate.rowCount).toBe(0)

    await expectPgFailure(['23514'], () =>
      client.query(
        `
          INSERT INTO public.board_scope (
            id, tenant_id, board_id, scope_type, scope_object_ref_id, sort_order
          ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'initiative', $4::uuid, 50)
        `,
        [CROSS_SCOPE_ID, ids.tenantA, ids.boardAUnowned, ids.refInitiativeB1]
      )
    )
    await expectPgFailure(['23503'], () =>
      client.query(
        `
          INSERT INTO public.board_scope (
            id, tenant_id, board_id, scope_type, scope_object_ref_id, sort_order
          ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'initiative', $4::uuid, 51)
        `,
        [CROSS_BOARD_SCOPE_ID, ids.tenantA, ids.boardBUnowned, ids.refInitiativeA2]
      )
    )

    await client.query(
      `
        INSERT INTO public.board_scope (
          id, tenant_id, board_id, scope_type, scope_object_ref_id,
          include_descendants, is_default_creation_context, sort_order
        ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'initiative', $4::uuid, TRUE, FALSE, 10)
      `,
      [OWN_SCOPE_ID, ids.tenantA, ids.boardAUnowned, ids.refInitiativeA2]
    )
    const ownScope = await client.query<{
      tenant_id: string
      include_descendants: boolean
    }>(
      `
        SELECT tenant_id::text, include_descendants
        FROM public.board_scope
        WHERE id = $1::uuid
      `,
      [OWN_SCOPE_ID]
    )
    expect(ownScope.rows).toEqual([{ tenant_id: ids.tenantA, include_descendants: true }])
    await client.query('DELETE FROM public.board_scope WHERE id = $1::uuid', [OWN_SCOPE_ID])

    await setTenantContext(client, ids.tenantB)
    const tenantBBoards = await countRows(client, 'task_board')
    const tenantBScopes = await countRows(client, 'board_scope')
    expect(tenantBBoards).toBe(4)
    expect(tenantBScopes).toBe(2)
    const hiddenTenantABoards = await client.query(
      'SELECT id FROM public.task_board WHERE tenant_id = $1::uuid',
      [ids.tenantA]
    )
    expect(hiddenTenantABoards.rowCount).toBe(0)

    await setTenantContext(client, null)
    const unscopedBoards = await countRows(client, 'task_board')
    const unscopedScopes = await countRows(client, 'board_scope')
    expect(unscopedBoards).toBe(0)
    expect(unscopedScopes).toBe(0)

    return {
      restricted_role: 'sara_app',
      tenant_a_board_count: tenantABoards,
      tenant_b_board_count: tenantBBoards,
      tenant_a_scope_count: tenantAScopes,
      tenant_b_scope_count: tenantBScopes,
      no_context_board_count: 0,
      no_context_scope_count: 0,
      own_scope_write_verified: true,
      cross_tenant_board_write_rejected: true,
      cross_tenant_scope_read_hidden: true,
      cross_tenant_scope_write_rejected: true,
      cross_tenant_reference_rejected: true,
    }
  } finally {
    await client.end()
  }
}
