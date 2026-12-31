import { execFileSync } from 'node:child_process'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

import { migrationSql as boardCoreMigrationSql } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260713_board_core_v1'
import {
  migrationSql as taskRefIntegrityMigrationSql,
  rollbackSql as taskRefIntegrityRollbackSql,
} from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260713_brd2_01_task_object_ref_integrity_v1'
import {
  migrationSql as membershipMigrationSql,
  rollbackSql as membershipRollbackSql,
} from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260713_brd2_02_board_membership_v1'
import {
  BOARD_CORE_LEGACY_CONSTRAINT_NAMES,
  BOARD_CORE_REHEARSAL_FIXTURE_IDS as ids,
  seedBoardCoreRehearsalFixture,
} from './board-core-rehearsal-fixture'
import {
  BoardCoreRehearsalHarness,
  loadBoardCoreRehearsalConfig,
} from './board-core-rehearsal-harness'

const legacyModeBoardId = '49000000-0000-4000-8000-000000000001'
const explicitOriginId = '49000000-0000-4000-8000-000000000002'
const positionId = '49000000-0000-4000-8000-000000000003'
const crossBoardPositionId = '49000000-0000-4000-8000-000000000004'
const nonApplicableMembershipId = '49000000-0000-4000-8000-000000000006'
const forgedDerivedOriginId = '49000000-0000-4000-8000-000000000007'

function requireRehearsalSourceCommit(env: NodeJS.ProcessEnv): string {
  const sourceCommit = env.SARA_BOARD_REHEARSAL_SOURCE_COMMIT ?? ''
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) {
    throw new Error(
      'SARA_BOARD_REHEARSAL_SOURCE_COMMIT must be exactly 40 lowercase hexadecimal characters'
    )
  }

  const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim()
  if (gitHead !== sourceCommit) {
    throw new Error('SARA_BOARD_REHEARSAL_SOURCE_COMMIT must equal the checked-out Git HEAD')
  }

  const worktreeStatus = execFileSync(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
    }
  ).trim()
  if (worktreeStatus) {
    throw new Error('BRD2 rehearsal requires a clean Git worktree')
  }

  return sourceCommit
}

function adminPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 2,
    statement_timeout: 60_000,
    query_timeout: 65_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
  })
}

async function executeReviewedSql(client: pg.PoolClient, statement: string): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query(statement)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

async function expectPgFailure(
  expectedCode: string,
  action: () => Promise<unknown>
): Promise<void> {
  let failure: unknown
  try {
    await action()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ code: expectedCode })
}

async function prepareProductionObjectRefColumns(client: pg.PoolClient): Promise<void> {
  await client.query(`
    ALTER TABLE public.object_ref
      ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'unknown',
      ADD COLUMN source_provider TEXT NULL,
      ADD COLUMN active_hat_id UUID NULL,
      ADD COLUMN source_version INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN visibility_scope TEXT NOT NULL DEFAULT 'tenant',
      ADD COLUMN privacy_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN no_ai_usage BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN ai_enrichment_state TEXT NOT NULL DEFAULT 'pending',
      ADD COLUMN next_enrichment_after TIMESTAMPTZ NULL,
      ADD COLUMN enrichment_error JSONB NULL;

    ALTER TABLE public.object_ref
      ADD CONSTRAINT object_ref_tenant_type_object_unique
      UNIQUE (tenant_id, object_type, object_id);
  `)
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
    [tenantId ?? '', '49000000-0000-4000-8000-000000000005']
  )
}

async function transferReplayOwnershipToSaraApp(client: pg.PoolClient): Promise<void> {
  await client.query(`
    GRANT USAGE, CREATE ON SCHEMA public TO sara_app;
    GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
      ON TABLE public.task_board, public.task, public.board_scope, public.object_ref
      TO sara_app;

    ALTER TABLE public.task_board OWNER TO sara_app;
    ALTER TABLE public.task OWNER TO sara_app;
    ALTER TABLE public.object_ref OWNER TO sara_app;
    ALTER TABLE public.board_scope OWNER TO sara_app;
    ALTER TABLE public.board_membership OWNER TO sara_app;
    ALTER TABLE public.board_membership_origin OWNER TO sara_app;
    ALTER TABLE public.board_view OWNER TO sara_app;
    ALTER TABLE public.board_view_item_position OWNER TO sara_app;

    ALTER FUNCTION public.board_identity_keys_immutable_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_membership_validate_object_ref_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_membership_origin_validate_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_view_item_position_validate_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_membership_touch_updated_at_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_view_ensure_legacy_kanban_v1() OWNER TO sara_app;
    ALTER FUNCTION public.board_membership_resolve_v1(UUID, UUID) OWNER TO sara_app;
    ALTER FUNCTION public.board_membership_origin_resolve_v1() OWNER TO sara_app;
  `)
}

async function replayAsNonBypassOwner(connectionString: string, statement: string): Promise<void> {
  const ownerClient = new pg.Client({ connectionString })
  await ownerClient.connect()
  try {
    const role = await ownerClient.query<{ bypass_rls: boolean; superuser: boolean }>(`
      SELECT rolbypassrls AS bypass_rls, rolsuper AS superuser
      FROM pg_roles
      WHERE rolname = current_user
    `)
    expect(role.rows).toEqual([{ bypass_rls: false, superuser: false }])

    await ownerClient.query('BEGIN')
    try {
      await ownerClient.query(statement)
      await ownerClient.query('COMMIT')
    } catch (error) {
      await ownerClient.query('ROLLBACK')
      throw error
    }
  } finally {
    await ownerClient.end()
  }
}

describe('BRD2 disposable Board membership migration rehearsal', () => {
  it('proves repair, apply-twice, backfill, resolution, RLS, guarded down, and teardown', async () => {
    const sourceCommit = requireRehearsalSourceCommit(process.env)
    const config = loadBoardCoreRehearsalConfig(process.env)
    const harness = new BoardCoreRehearsalHarness(config)

    const result = await harness.run(async ({ config: runConfig }) => {
      const pool = adminPool(runConfig.migrationDatabaseUrl)
      let client: pg.PoolClient | null = null
      try {
        client = await pool.connect()
        await seedBoardCoreRehearsalFixture(client)
        await prepareProductionObjectRefColumns(client)
        await executeReviewedSql(client, boardCoreMigrationSql)

        // Exercise both frozen Initiative descendant branches: Tenant A stays
        // exact-only; Tenant B includes Goal-linked Tasks.
        await client.query(
          `
            UPDATE public.board_scope
            SET include_descendants = TRUE
            WHERE tenant_id = $1::uuid
              AND board_id = $2::uuid
              AND scope_type = 'initiative'
          `,
          [ids.tenantB, ids.boardBInitiative]
        )

        const integritySourceBlocker = new pg.Client({
          connectionString: runConfig.migrationDatabaseUrl,
        })
        await integritySourceBlocker.connect()
        try {
          await integritySourceBlocker.query('BEGIN')
          await integritySourceBlocker.query(
            'UPDATE public.task SET updated_at = updated_at WHERE id = $1::uuid',
            [ids.taskAAssigned]
          )
          await expectPgFailure('55P03', () =>
            executeReviewedSql(client!, taskRefIntegrityMigrationSql)
          )
          await integritySourceBlocker.query('ROLLBACK')
        } finally {
          await integritySourceBlocker.end()
        }

        await executeReviewedSql(client, taskRefIntegrityMigrationSql)
        const repairedRefs = await client.query<{
          missing_live: number
          deleted_live: number
          stale_active: number
          repaired_provider: string | null
          repaired_hash_length: number
          stale_tombstoned: boolean
        }>(
          `
            WITH live_ref_state AS (
              SELECT
                task_record.id,
                bool_or(ref.id IS NOT NULL AND ref.deleted_at IS NULL) AS has_active,
                bool_or(ref.id IS NOT NULL AND ref.deleted_at IS NOT NULL) AS has_deleted
              FROM public.task AS task_record
              LEFT JOIN public.object_ref AS ref
                ON ref.tenant_id = task_record.tenant_id
               AND ref.object_type = 'task'
               AND ref.object_id = task_record.id
              WHERE task_record.deleted_at IS NULL
              GROUP BY task_record.id
            )
            SELECT
              count(*) FILTER (WHERE NOT has_active)::integer AS missing_live,
              count(*) FILTER (WHERE has_deleted)::integer AS deleted_live,
              (
                SELECT count(*)::integer
                FROM public.object_ref AS ref
                WHERE ref.object_type = 'task'
                  AND ref.deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.task AS task_record
                    WHERE task_record.tenant_id = ref.tenant_id
                      AND task_record.id = ref.object_id
                      AND task_record.deleted_at IS NULL
                  )
              ) AS stale_active,
              (
                SELECT ref.source_provider
                FROM public.object_ref AS ref
                WHERE ref.tenant_id = $1::uuid
                  AND ref.object_type = 'task'
                  AND ref.object_id = $2::uuid
              ) AS repaired_provider,
              (
                SELECT char_length(ref.source_hash)::integer
                FROM public.object_ref AS ref
                WHERE ref.tenant_id = $1::uuid
                  AND ref.object_type = 'task'
                  AND ref.object_id = $2::uuid
              ) AS repaired_hash_length,
              (
                SELECT ref.deleted_at IS NOT NULL
                FROM public.object_ref AS ref
                WHERE ref.id = $3::uuid
              ) AS stale_tombstoned
            FROM live_ref_state
          `,
          [ids.tenantA, ids.taskAUnassignedMissingRef, ids.refStaleTask]
        )
        expect(repairedRefs.rows).toEqual([
          {
            missing_live: 0,
            deleted_live: 0,
            stale_active: 0,
            repaired_provider: 'sara',
            repaired_hash_length: 64,
            stale_tombstoned: true,
          },
        ])

        const constraints = await client.query<{ name: string; validated: boolean }>(
          `
            SELECT conname AS name, convalidated AS validated
            FROM pg_constraint
            WHERE conname = ANY($1::text[])
            ORDER BY conname
          `,
          [[...BOARD_CORE_LEGACY_CONSTRAINT_NAMES]]
        )
        expect(constraints.rows).toEqual(
          [...BOARD_CORE_LEGACY_CONSTRAINT_NAMES].sort().map((name) => ({ name, validated: true }))
        )

        const firstRepairSnapshot = await client.query(
          `
            SELECT id::text, source_hash, source_version, source_provider,
              deleted_at::text, updated_at::text
            FROM public.object_ref
            WHERE object_type = 'task'
            ORDER BY tenant_id, object_id
          `
        )
        await executeReviewedSql(client, taskRefIntegrityMigrationSql)
        const secondRepairSnapshot = await client.query(
          `
            SELECT id::text, source_hash, source_version, source_provider,
              deleted_at::text, updated_at::text
            FROM public.object_ref
            WHERE object_type = 'task'
            ORDER BY tenant_id, object_id
          `
        )
        expect(secondRepairSnapshot.rows).toEqual(firstRepairSnapshot.rows)

        const membershipSourceBlocker = new pg.Client({
          connectionString: runConfig.migrationDatabaseUrl,
        })
        await membershipSourceBlocker.connect()
        try {
          await membershipSourceBlocker.query('BEGIN')
          await membershipSourceBlocker.query(
            'UPDATE public.board_scope SET updated_at = updated_at WHERE tenant_id = $1::uuid',
            [ids.tenantA]
          )
          await expectPgFailure('55P03', () => executeReviewedSql(client!, membershipMigrationSql))
          await membershipSourceBlocker.query('ROLLBACK')
        } finally {
          await membershipSourceBlocker.end()
        }

        await executeReviewedSql(client, membershipMigrationSql)
        const firstMembershipSnapshot = await client.query(
          `
            SELECT id::text, tenant_id::text, board_id::text, object_ref_id::text,
              is_active, resolved_effect, winning_origin_kind,
              winning_origin_id::text, version::text, resolved_at::text,
              created_at::text, updated_at::text
            FROM public.board_membership
            ORDER BY tenant_id, board_id, object_ref_id
          `
        )
        const firstOriginSnapshot = await client.query(
          `
            SELECT id::text, tenant_id::text, board_id::text, membership_id::text,
              origin_kind, effect, origin_key, board_scope_id::text,
              created_by::text, created_at::text, updated_at::text
            FROM public.board_membership_origin
            ORDER BY tenant_id, board_id, membership_id, origin_key
          `
        )
        expect(firstMembershipSnapshot.rowCount).toBe(5)
        expect(firstOriginSnapshot.rowCount).toBe(8)
        expect(
          firstOriginSnapshot.rows.filter((row) => row.origin_kind === 'legacy_primary')
        ).toHaveLength(4)
        expect(firstOriginSnapshot.rows.filter((row) => row.origin_kind === 'scope')).toHaveLength(
          4
        )

        const catalogs = await client.query<{
          active_memberships: number
          system_views: number
          positions: number
        }>(`
          SELECT
            (SELECT count(*)::integer FROM public.board_membership WHERE is_active) AS active_memberships,
            (SELECT count(*)::integer FROM public.board_view WHERE key = 'legacy-kanban') AS system_views,
            (SELECT count(*)::integer FROM public.board_view_item_position) AS positions
        `)
        expect(catalogs.rows).toEqual([{ active_memberships: 5, system_views: 8, positions: 0 }])

        const descendantCases = await client.query<{
          tenant_a_goal_on_initiative: boolean
          tenant_b_goal_on_initiative: boolean
        }>(
          `
            SELECT
              EXISTS (
                SELECT 1
                FROM public.board_membership AS membership
                INNER JOIN public.object_ref AS ref
                  ON ref.tenant_id = membership.tenant_id
                 AND ref.id = membership.object_ref_id
                WHERE membership.tenant_id = $1::uuid
                  AND membership.board_id = $2::uuid
                  AND ref.object_id = $3::uuid
              ) AS tenant_a_goal_on_initiative,
              EXISTS (
                SELECT 1
                FROM public.board_membership AS membership
                INNER JOIN public.object_ref AS ref
                  ON ref.tenant_id = membership.tenant_id
                 AND ref.id = membership.object_ref_id
                WHERE membership.tenant_id = $4::uuid
                  AND membership.board_id = $5::uuid
                  AND ref.object_id = $6::uuid
                  AND membership.is_active
              ) AS tenant_b_goal_on_initiative
          `,
          [
            ids.tenantA,
            ids.boardAInitiative,
            ids.taskAGoal,
            ids.tenantB,
            ids.boardBInitiative,
            ids.taskBGoal,
          ]
        )
        expect(descendantCases.rows).toEqual([
          { tenant_a_goal_on_initiative: false, tenant_b_goal_on_initiative: true },
        ])

        await transferReplayOwnershipToSaraApp(client)
        await replayAsNonBypassOwner(runConfig.appDatabaseUrl, membershipMigrationSql)
        const secondMembershipSnapshot = await client.query(
          `
            SELECT id::text, tenant_id::text, board_id::text, object_ref_id::text,
              is_active, resolved_effect, winning_origin_kind,
              winning_origin_id::text, version::text, resolved_at::text,
              created_at::text, updated_at::text
            FROM public.board_membership
            ORDER BY tenant_id, board_id, object_ref_id
          `
        )
        const secondOriginSnapshot = await client.query(
          `
            SELECT id::text, tenant_id::text, board_id::text, membership_id::text,
              origin_kind, effect, origin_key, board_scope_id::text,
              created_by::text, created_at::text, updated_at::text
            FROM public.board_membership_origin
            ORDER BY tenant_id, board_id, membership_id, origin_key
          `
        )
        expect(secondMembershipSnapshot.rows).toEqual(firstMembershipSnapshot.rows)
        expect(secondOriginSnapshot.rows).toEqual(firstOriginSnapshot.rows)

        const primaryMembership = await client.query<{ id: string }>(
          `
            SELECT membership.id::text AS id
            FROM public.board_membership AS membership
            INNER JOIN public.object_ref AS ref
              ON ref.tenant_id = membership.tenant_id
             AND ref.id = membership.object_ref_id
            WHERE membership.tenant_id = $1::uuid
              AND membership.board_id = $2::uuid
              AND ref.object_id = $3::uuid
          `,
          [ids.tenantB, ids.boardBGoal, ids.taskBGoal]
        )
        const primaryMembershipId = primaryMembership.rows[0]!.id
        await client.query(
          `
            INSERT INTO public.board_membership_origin (
              id, tenant_id, board_id, membership_id, origin_kind,
              effect, origin_key, created_by
            ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'explicit',
              'exclude', 'explicit', NULL)
          `,
          [explicitOriginId, ids.tenantB, ids.boardBGoal, primaryMembershipId]
        )
        const legacyWins = await client.query<{
          is_active: boolean
          resolved_effect: string
          winning_origin_kind: string
        }>(
          `
            SELECT is_active, resolved_effect, winning_origin_kind
            FROM public.board_membership
            WHERE tenant_id = $1::uuid AND id = $2::uuid
          `,
          [ids.tenantB, primaryMembershipId]
        )
        expect(legacyWins.rows).toEqual([
          {
            is_active: true,
            resolved_effect: 'include',
            winning_origin_kind: 'legacy_primary',
          },
        ])

        await expectPgFailure('55000', () =>
          replayAsNonBypassOwner(runConfig.appDatabaseUrl, membershipRollbackSql)
        )
        await client.query('DELETE FROM public.board_membership_origin WHERE id = $1::uuid', [
          explicitOriginId,
        ])

        const extraMembership = await client.query<{ id: string; view_id: string }>(
          `
            SELECT membership.id::text AS id, view_record.id::text AS view_id
            FROM public.board_membership AS membership
            INNER JOIN public.object_ref AS ref
              ON ref.tenant_id = membership.tenant_id
             AND ref.id = membership.object_ref_id
            INNER JOIN public.board_view AS view_record
              ON view_record.tenant_id = membership.tenant_id
             AND view_record.board_id = membership.board_id
             AND view_record.key = 'legacy-kanban'
            WHERE membership.tenant_id = $1::uuid
              AND membership.board_id = $2::uuid
              AND ref.object_id = $3::uuid
          `,
          [ids.tenantB, ids.boardBInitiative, ids.taskBGoal]
        )
        const extraMembershipId = extraMembership.rows[0]!.id
        const extraViewId = extraMembership.rows[0]!.view_id

        await expectPgFailure('23514', () =>
          client!.query(
            'UPDATE public.board_membership SET board_id = $1::uuid WHERE id = $2::uuid',
            [ids.boardBUnowned, extraMembershipId]
          )
        )
        await expectPgFailure('23514', () =>
          client!.query('UPDATE public.board_view SET board_id = $1::uuid WHERE id = $2::uuid', [
            ids.boardBUnowned,
            extraViewId,
          ])
        )
        await expectPgFailure('23514', () =>
          client!.query(
            `
              INSERT INTO public.board_membership_origin (
                id, tenant_id, board_id, membership_id, origin_kind,
                effect, origin_key, created_by
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid,
                'legacy_primary', 'include', 'legacy_primary', NULL)
            `,
            [forgedDerivedOriginId, ids.tenantB, ids.boardBInitiative, extraMembershipId]
          )
        )

        const nonApplicableScopeFixture = await client.query<{
          scope_id: string
          effect: string
          task_ref_id: string
        }>(
          `
            SELECT
              scope.id::text AS scope_id,
              scope.mode AS effect,
              task_ref.id::text AS task_ref_id
            FROM public.board_scope AS scope
            CROSS JOIN public.object_ref AS task_ref
            WHERE scope.tenant_id = $1::uuid
              AND scope.board_id = $2::uuid
              AND scope.scope_type = 'initiative'
              AND task_ref.tenant_id = $1::uuid
              AND task_ref.object_type = 'task'
              AND task_ref.object_id = $3::uuid
              AND task_ref.deleted_at IS NULL
          `,
          [ids.tenantA, ids.boardAInitiative, ids.taskAGoal]
        )
        await client.query(
          `
            INSERT INTO public.board_membership (
              id, tenant_id, board_id, object_ref_id
            ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
          `,
          [
            nonApplicableMembershipId,
            ids.tenantA,
            ids.boardAInitiative,
            nonApplicableScopeFixture.rows[0]!.task_ref_id,
          ]
        )
        await expectPgFailure('23514', () =>
          client!.query(
            `
              INSERT INTO public.board_membership_origin (
                id, tenant_id, board_id, membership_id, origin_kind,
                effect, origin_key, board_scope_id, created_by
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'scope',
                $5, 'scope:' || $6::text, $6::uuid, NULL)
            `,
            [
              forgedDerivedOriginId,
              ids.tenantA,
              ids.boardAInitiative,
              nonApplicableMembershipId,
              nonApplicableScopeFixture.rows[0]!.effect,
              nonApplicableScopeFixture.rows[0]!.scope_id,
            ]
          )
        )
        await client.query('DELETE FROM public.board_membership WHERE id = $1::uuid', [
          nonApplicableMembershipId,
        ])

        // Reinsert two distinct, valid child origins concurrently while both
        // transactions already hold the FK's KEY SHARE parent lock. A resolver
        // that upgrades to FOR UPDATE deadlocks here; FOR NO KEY UPDATE remains
        // KEY SHARE-compatible and serializes the two resolutions safely.
        const capturedScopeOrigin = await client.query<{
          id: string
          board_scope_id: string
          effect: string
        }>(
          `
            SELECT id::text, board_scope_id::text, effect
            FROM public.board_membership_origin
            WHERE tenant_id = $1::uuid
              AND membership_id = $2::uuid
              AND origin_kind = 'scope'
          `,
          [ids.tenantB, extraMembershipId]
        )
        expect(capturedScopeOrigin.rowCount).toBe(1)
        await expectPgFailure('23514', () =>
          client!.query(
            `
              UPDATE public.board_membership_origin
              SET origin_key = 'scope:retargeted'
              WHERE id = $1::uuid
            `,
            [capturedScopeOrigin.rows[0]!.id]
          )
        )
        await client.query('DELETE FROM public.board_membership_origin WHERE id = $1::uuid', [
          capturedScopeOrigin.rows[0]!.id,
        ])

        const concurrentFirst = new pg.Client({ connectionString: runConfig.migrationDatabaseUrl })
        const concurrentSecond = new pg.Client({ connectionString: runConfig.migrationDatabaseUrl })
        await Promise.all([concurrentFirst.connect(), concurrentSecond.connect()])
        try {
          await concurrentFirst.query('BEGIN')
          await concurrentSecond.query('BEGIN')
          await Promise.all([
            concurrentFirst.query(
              `
                SELECT 1
                FROM public.board_membership
                WHERE tenant_id = $1::uuid AND id = $2::uuid
                FOR KEY SHARE
              `,
              [ids.tenantB, extraMembershipId]
            ),
            concurrentSecond.query(
              `
                SELECT 1
                FROM public.board_membership
                WHERE tenant_id = $1::uuid AND id = $2::uuid
                FOR KEY SHARE
              `,
              [ids.tenantB, extraMembershipId]
            ),
          ])
          const firstInsert = concurrentFirst.query(
            `
              INSERT INTO public.board_membership_origin (
                id, tenant_id, board_id, membership_id, origin_kind,
                effect, origin_key, created_by
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'explicit',
                'include', 'explicit', NULL)
            `,
            [explicitOriginId, ids.tenantB, ids.boardBInitiative, extraMembershipId]
          )
          await new Promise((resolve) => setTimeout(resolve, 50))
          const secondInsert = concurrentSecond.query(
            `
              INSERT INTO public.board_membership_origin (
                id, tenant_id, board_id, membership_id, origin_kind,
                effect, origin_key, board_scope_id, created_by
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'scope',
                $5, 'scope:' || $6::text, $6::uuid, NULL)
            `,
            [
              capturedScopeOrigin.rows[0]!.id,
              ids.tenantB,
              ids.boardBInitiative,
              extraMembershipId,
              capturedScopeOrigin.rows[0]!.effect,
              capturedScopeOrigin.rows[0]!.board_scope_id,
            ]
          )
          await firstInsert
          await concurrentFirst.query('COMMIT')
          await secondInsert
          await concurrentSecond.query('COMMIT')
        } catch (error) {
          await Promise.allSettled([
            concurrentFirst.query('ROLLBACK'),
            concurrentSecond.query('ROLLBACK'),
          ])
          throw error
        } finally {
          await Promise.all([concurrentFirst.end(), concurrentSecond.end()])
        }
        const concurrentResolution = await client.query<{
          explicit_count: number
          scope_count: number
          explicit_effect: string
          is_active: boolean
          resolved_effect: string
          winning_origin_kind: string
        }>(
          `
            SELECT
              count(*) FILTER (WHERE origin.origin_kind = 'explicit')::integer AS explicit_count,
              count(*) FILTER (WHERE origin.origin_kind = 'scope')::integer AS scope_count,
              max(origin.effect) FILTER (WHERE origin.origin_kind = 'explicit') AS explicit_effect,
              membership.is_active,
              membership.resolved_effect,
              membership.winning_origin_kind
            FROM public.board_membership AS membership
            INNER JOIN public.board_membership_origin AS origin
              ON origin.tenant_id = membership.tenant_id
             AND origin.membership_id = membership.id
            WHERE membership.tenant_id = $1::uuid
              AND membership.id = $2::uuid
            GROUP BY membership.id
          `,
          [ids.tenantB, extraMembershipId]
        )
        expect(concurrentResolution.rows).toEqual([
          {
            explicit_count: 1,
            scope_count: 1,
            explicit_effect: 'include',
            is_active: true,
            resolved_effect: 'include',
            winning_origin_kind: 'explicit',
          },
        ])
        await client.query('DELETE FROM public.board_membership_origin WHERE id = $1::uuid', [
          explicitOriginId,
        ])

        await expectPgFailure('23514', () =>
          client!.query(
            `
              INSERT INTO public.board_view_item_position (
                id, tenant_id, view_id, membership_id, group_key, position
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'status:todo', -1)
            `,
            [positionId, ids.tenantB, extraViewId, extraMembershipId]
          )
        )
        const otherBoardView = await client.query<{ id: string }>(
          `
            SELECT id::text AS id
            FROM public.board_view
            WHERE tenant_id = $1::uuid AND board_id = $2::uuid
          `,
          [ids.tenantB, ids.boardBUnowned]
        )
        await expectPgFailure('23514', () =>
          client!.query(
            `
              INSERT INTO public.board_view_item_position (
                id, tenant_id, view_id, membership_id, group_key, position
              ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'status:todo', 0)
            `,
            [crossBoardPositionId, ids.tenantB, otherBoardView.rows[0]!.id, extraMembershipId]
          )
        )

        await client.query(
          `
            INSERT INTO public.board_view_item_position (
              id, tenant_id, view_id, membership_id, group_key, position
            ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'status:todo', 1024)
          `,
          [positionId, ids.tenantB, extraViewId, extraMembershipId]
        )
        await expectPgFailure('23514', () =>
          client!.query(
            `
              UPDATE public.board_view_item_position
              SET group_key = 'status:doing'
              WHERE id = $1::uuid
            `,
            [positionId]
          )
        )
        await expectPgFailure('55000', () => executeReviewedSql(client!, membershipRollbackSql))
        await client.query('DELETE FROM public.board_view_item_position WHERE id = $1::uuid', [
          positionId,
        ])

        const appClient = new pg.Client({ connectionString: runConfig.appDatabaseUrl })
        await appClient.connect()
        try {
          await setTenantContext(appClient, ids.tenantA)
          const tenantAVisible = await appClient.query<{
            memberships: number
            views: number
          }>(`
            SELECT
              (SELECT count(*)::integer FROM public.board_membership) AS memberships,
              (SELECT count(*)::integer FROM public.board_view) AS views
          `)
          expect(tenantAVisible.rows).toEqual([{ memberships: 2, views: 4 }])

          const hiddenCrossTenantUpdate = await appClient.query(
            `
              UPDATE public.board_view
              SET name = 'Cross-tenant mutation must stay hidden'
              WHERE tenant_id = $1::uuid
              RETURNING id
            `,
            [ids.tenantB]
          )
          expect(hiddenCrossTenantUpdate.rowCount).toBe(0)

          // Forced RLS hides both referenced rows from the same-Board trigger,
          // which rejects the attempted foreign write before policy WITH CHECK.
          await expectPgFailure('23514', () =>
            appClient.query(
              `
                INSERT INTO public.board_view_item_position (
                  id, tenant_id, view_id, membership_id, group_key, position
                ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'status:todo', 0)
              `,
              [crossBoardPositionId, ids.tenantB, extraViewId, extraMembershipId]
            )
          )

          await appClient.query(
            `
              INSERT INTO public.task_board (
                id, tenant_id, name, owner_type, initiative_id, goal_id, hat_id
              ) VALUES ($1::uuid, $2::uuid, 'Legacy rollout Board', 'none', NULL, NULL, NULL)
            `,
            [legacyModeBoardId, ids.tenantA]
          )
          const legacyModeView = await appClient.query<{ count: number }>(
            `
              SELECT count(*)::integer AS count
              FROM public.board_view
              WHERE tenant_id = $1::uuid
                AND board_id = $2::uuid
                AND key = 'legacy-kanban'
            `,
            [ids.tenantA, legacyModeBoardId]
          )
          expect(legacyModeView.rows).toEqual([{ count: 1 }])

          await setTenantContext(appClient, null)
          const noContext = await appClient.query<{
            memberships: number
            origins: number
            views: number
            positions: number
          }>(`
            SELECT
              (SELECT count(*)::integer FROM public.board_membership) AS memberships,
              (SELECT count(*)::integer FROM public.board_membership_origin) AS origins,
              (SELECT count(*)::integer FROM public.board_view) AS views,
              (SELECT count(*)::integer FROM public.board_view_item_position) AS positions
          `)
          expect(noContext.rows).toEqual([{ memberships: 0, origins: 0, views: 0, positions: 0 }])
        } finally {
          await appClient.end()
        }

        await client.query('DELETE FROM public.task_board WHERE id = $1::uuid', [legacyModeBoardId])

        const stableBeforeExclude = await client.query<{ id: string }>(
          'SELECT id::text AS id FROM public.board_membership WHERE id = $1::uuid',
          [extraMembershipId]
        )
        await client.query(
          `
            UPDATE public.board_scope
            SET mode = 'exclude',
                is_default_creation_context = FALSE
            WHERE tenant_id = $1::uuid
              AND board_id = $2::uuid
              AND scope_type = 'initiative'
          `,
          [ids.tenantB, ids.boardBInitiative]
        )
        await executeReviewedSql(client, membershipMigrationSql)
        const stableAfterExclude = await client.query<{
          id: string
          is_active: boolean
          resolved_effect: string
          winning_origin_kind: string
        }>(
          `
            SELECT id::text, is_active, resolved_effect, winning_origin_kind
            FROM public.board_membership
            WHERE id = $1::uuid
          `,
          [extraMembershipId]
        )
        expect(stableAfterExclude.rows).toEqual([
          {
            id: stableBeforeExclude.rows[0]!.id,
            is_active: false,
            resolved_effect: 'exclude',
            winning_origin_kind: 'scope',
          },
        ])
        await expectPgFailure('55000', () => executeReviewedSql(client!, membershipRollbackSql))

        await client.query(
          `
            UPDATE public.board_scope
            SET mode = 'include',
                is_default_creation_context = TRUE
            WHERE tenant_id = $1::uuid
              AND board_id = $2::uuid
              AND scope_type = 'initiative'
          `,
          [ids.tenantB, ids.boardBInitiative]
        )
        await executeReviewedSql(client, membershipMigrationSql)

        await replayAsNonBypassOwner(runConfig.appDatabaseUrl, membershipRollbackSql)
        const afterDown = await client.query<{
          membership_table: string | null
          origin_table: string | null
          view_table: string | null
          position_table: string | null
          exclude_scope_allowed: boolean
          validated_constraint_count: number
          missing_live_ref_count: number
          stale_active_ref_count: number
        }>(
          `
            SELECT
              to_regclass('public.board_membership')::text AS membership_table,
              to_regclass('public.board_membership_origin')::text AS origin_table,
              to_regclass('public.board_view')::text AS view_table,
              to_regclass('public.board_view_item_position')::text AS position_table,
              COALESCE((
                SELECT pg_get_constraintdef(constraint_record.oid) ILIKE '%exclude%'
                FROM pg_constraint AS constraint_record
                WHERE constraint_record.conrelid = 'public.board_scope'::regclass
                  AND constraint_record.conname = 'board_scope_mode_check'
              ), FALSE) AS exclude_scope_allowed,
              (
                SELECT count(*)::integer
                FROM pg_constraint
                WHERE conname = ANY($1::text[])
                  AND convalidated
              ) AS validated_constraint_count,
              (
                SELECT count(*)::integer
                FROM public.task AS task_record
                WHERE task_record.deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.object_ref AS ref
                    WHERE ref.tenant_id = task_record.tenant_id
                      AND ref.object_type = 'task'
                      AND ref.object_id = task_record.id
                      AND ref.deleted_at IS NULL
                  )
              ) AS missing_live_ref_count,
              (
                SELECT count(*)::integer
                FROM public.object_ref AS ref
                WHERE ref.object_type = 'task'
                  AND ref.deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.task AS task_record
                    WHERE task_record.tenant_id = ref.tenant_id
                      AND task_record.id = ref.object_id
                      AND task_record.deleted_at IS NULL
                  )
              ) AS stale_active_ref_count
          `,
          [[...BOARD_CORE_LEGACY_CONSTRAINT_NAMES]]
        )
        expect(afterDown.rows).toEqual([
          {
            membership_table: null,
            origin_table: null,
            view_table: null,
            position_table: null,
            exclude_scope_allowed: false,
            validated_constraint_count: 4,
            missing_live_ref_count: 0,
            stale_active_ref_count: 0,
          },
        ])

        await executeReviewedSql(client, membershipRollbackSql)
        await executeReviewedSql(client, taskRefIntegrityRollbackSql)

        return {
          source_commit: sourceCommit,
          repaired_refs: true,
          validated_constraints: true,
          membership_count: firstMembershipSnapshot.rowCount,
          origin_count: firstOriginSnapshot.rowCount,
          system_view_count: catalogs.rows[0]!.system_views,
          position_count: catalogs.rows[0]!.positions,
          descendant_cases: descendantCases.rows[0]!,
          legacy_primary_precedence: legacyWins.rows[0]!,
          stable_inactive_membership: stableAfterExclude.rows[0]!,
          concurrent_resolution: concurrentResolution.rows[0]!,
          non_bypass_owner_replay: true,
          source_write_locks_fail_closed: true,
          immutable_identity_guards: true,
          derived_origin_applicability_guards: true,
          guarded_down: true,
          rls: true,
          legacy_mode_board_view_trigger: true,
          passed: true,
        }
      } finally {
        client?.release()
        await pool.end()
      }
    })

    expect(result.value).toMatchObject({
      source_commit: sourceCommit,
      repaired_refs: true,
      validated_constraints: true,
      membership_count: 5,
      origin_count: 8,
      system_view_count: 8,
      position_count: 0,
      guarded_down: true,
      rls: true,
      legacy_mode_board_view_trigger: true,
      non_bypass_owner_replay: true,
      source_write_locks_fail_closed: true,
      immutable_identity_guards: true,
      derived_origin_applicability_guards: true,
      concurrent_resolution: {
        explicit_count: 1,
        scope_count: 1,
        explicit_effect: 'include',
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'explicit',
      },
      passed: true,
    })
    expect(result.teardown).toMatchObject({
      database_name: config.target.databaseName,
      database_dropped: true,
      database_absence_verified: true,
    })
    process.stdout.write(
      `BRD2_REHEARSAL_EVIDENCE=${JSON.stringify({
        schema: 'sara.board.brd2-rehearsal-evidence.v1',
        source_commit: sourceCommit,
        value: result.value,
        manifest: result.manifest,
        teardown: result.teardown,
      })}\n`
    )
  }, 180_000)
})
