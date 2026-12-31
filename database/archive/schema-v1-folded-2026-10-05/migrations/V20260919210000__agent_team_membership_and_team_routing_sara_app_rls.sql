-- Control issue #1201: agent_team_membership carries exactly one RLS policy, `privileged_only`,
-- which admits only postgres/service_role/supabase_admin/supabase_auth_admin. The production
-- runtime role `sara_app` — the role the app's own DATABASE_URL connects as — is not in that list,
-- so a normal RLS-scoped SELECT/INSERT/DELETE from the app returns/affects zero rows even though
-- the table already GRANTs sara_app SELECT, INSERT, DELETE, UPDATE at the object level (see
-- `database/schema-v1/schema.sql`). Confirmed empirically against a schema-v1 test database with
-- role forced to sara_app: a fixture row that is otherwise correct (team_config active, membership
-- is_enabled=true, agent status=active) returns 0 rows.
--
-- Two real call sites hit this today through the ordinary sara_app connection:
--   * apps/core/src/coreengine/mailboxPersistencePorts.ts (AuthoritativeTeamEligibilityPort,
--     PR #1097) — read-only eligibility check.
--   * apps/core/src/services/TeamConfigService.ts (wired to apps/core/src/routes/team-config.ts)
--     — reads on list/activate and INSERT/DELETE on draft create/update (delete+reinsert, no
--     UPDATE statement in the current source).
--
-- This is additive only: the existing `privileged_only` policy is left exactly as-is. Postgres ORs
-- multiple permissive policies together per role, so this adds a path for sara_app without
-- widening what the four privileged roles already have. The shape mirrors the established
-- `sara_app_indirect_tenant_isolation` convention already used elsewhere in the baseline for
-- tenant-less child tables joined through a tenant-bearing parent (e.g. agent_events -> agent_runs,
-- agent_steps -> agent_runs in database/schema-v1/schema.sql): agent_team_membership carries no
-- tenant_id of its own, so tenant scope is derived through its team_config_id foreign key to
-- team_config, which already has its own `sara_app_tenant_isolation` policy built on the same
-- app_can_access_tenant(tenant_id) helper.
--
-- Scoped to FOR ALL because the confirmed call sites need SELECT, INSERT and DELETE, and FOR ALL
-- matches the object-level GRANT that already exists for this table (no narrower FOR clause would
-- reduce anything the table grant does not already gate on its own).
--
-- Ownership note: agent_team_membership moved from `postgres` to `sara_migration_admin` in the
-- 2026-09-16 baseline ownership transfer (PR #1065) because it is not one of the four relations
-- `database/schema-v1/verify.sql` pins by name. Flyway (which runs DDL as sara_migration_admin) can
-- therefore create this policy directly; verified against a fresh schema-v1 test database.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.agent_team_membership
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.team_config parent
      WHERE parent.id = agent_team_membership.team_config_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.team_config parent
      WHERE parent.id = agent_team_membership.team_config_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- team_routing carries the identical gap: only `privileged_only`, no sara_app policy at all, same
-- table shape (team_config_id FK, no tenant_id of its own), and the same object-level GRANT
-- (SELECT, INSERT, DELETE, UPDATE to sara_app already present — RLS was the only thing blocking
-- it). It is written through by the same TeamConfigService (apps/core/src/routes/team-config.ts)
-- on the same draft create/activate delete+reinsert path as agent_team_membership. Flagged as a
-- side finding during the #1201 investigation; folded into this migration rather than filed
-- separately since it is the identical fix shape against the identical risk profile. Ownership:
-- team_routing is likewise not one of the four relations `database/schema-v1/verify.sql` pins by
-- name, so it too moved to `sara_migration_admin` in the 2026-09-16 transfer (PR #1065).
CREATE POLICY sara_app_indirect_tenant_isolation ON public.team_routing
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.team_config parent
      WHERE parent.id = team_routing.team_config_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.team_config parent
      WHERE parent.id = team_routing.team_config_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );
