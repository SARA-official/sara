-- Board ownership transfer: the five board tables and their ten functions move from
-- supabase_admin to sara_migration_admin, so Flyway (which runs as sara_migration_admin) can alter
-- them. Owner decision 5A, 2026-09-26.
--
-- Two callers, one text:
--   * `node scripts/db-v1/cli.mjs fresh` runs it after the baseline, the board reference grant and
--     the baseline ownership transfer, so a Fresh database ends in the same state as live.
--   * The live cluster runs it once, as supabase_admin (the only role that can hand these objects
--     over), outside a migration train:
--       docker exec -i supabase_db_web psql -h 127.0.0.1 -U supabase_admin -d postgres -X \
--         < scripts/db-v1/board-ownership-transfer.sql
--
-- ALTER ... OWNER renames the old owner to the new one as both grantee and grantor in every ACL
-- entry. The grantees, privileges, entry counts (20 per table, 3 per function), policies, RLS and
-- FORCE RLS flags and triggers stay the same. The BRD3 column grant becomes
-- sara_migration_admin=x/sara_migration_admin. Nothing here is SECURITY DEFINER. One behaviour
-- changes: FORCE RLS now binds the owner, so a data backfill on these tables needs the same
-- NO FORCE / FORCE bracket as other migration-owned tables.
--
-- Running it again is a no-op. Undo: scripts/db-v1/board-ownership-transfer-rollback.sql.
-- Verification: scripts/db-v1/verify-boards-either-owner.sql, via `cli.mjs verify`, accepts both
-- owners.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.board_scope OWNER TO sara_migration_admin;
ALTER TABLE public.board_membership OWNER TO sara_migration_admin;
ALTER TABLE public.board_membership_origin OWNER TO sara_migration_admin;
ALTER TABLE public.board_view OWNER TO sara_migration_admin;
ALTER TABLE public.board_view_item_position OWNER TO sara_migration_admin;

ALTER FUNCTION public.board_scope_validate_object_type_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_scope_touch_updated_at_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_identity_keys_immutable_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_membership_validate_object_ref_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_membership_origin_validate_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_view_item_position_validate_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_membership_touch_updated_at_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_view_ensure_legacy_kanban_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_membership_resolve_v1(uuid, uuid) OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_membership_origin_resolve_v1() OWNER TO sara_migration_admin;

COMMIT;
