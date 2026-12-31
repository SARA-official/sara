-- Undo of scripts/db-v1/board-ownership-transfer.sql. Run once, as supabase_admin:
--   docker exec -i supabase_db_web psql -h 127.0.0.1 -U supabase_admin -d postgres -X \
--     < scripts/db-v1/board-ownership-transfer-rollback.sql
--
-- Handing the objects back renames sara_migration_admin to supabase_admin in every ACL entry. For
-- the BRD3 column grant that renames the grantee too, which gives supabase_admin=x/supabase_admin
-- instead of the original sara_migration_admin=x/supabase_admin. The last two statements restore
-- it. Afterwards, diff the catalog against the pre-transfer snapshot.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.board_scope OWNER TO supabase_admin;
ALTER TABLE public.board_membership OWNER TO supabase_admin;
ALTER TABLE public.board_membership_origin OWNER TO supabase_admin;
ALTER TABLE public.board_view OWNER TO supabase_admin;
ALTER TABLE public.board_view_item_position OWNER TO supabase_admin;

ALTER FUNCTION public.board_scope_validate_object_type_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_scope_touch_updated_at_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_identity_keys_immutable_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_membership_validate_object_ref_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_membership_origin_validate_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_view_item_position_validate_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_membership_touch_updated_at_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_view_ensure_legacy_kanban_v1() OWNER TO supabase_admin;
ALTER FUNCTION public.board_membership_resolve_v1(uuid, uuid) OWNER TO supabase_admin;
ALTER FUNCTION public.board_membership_origin_resolve_v1() OWNER TO supabase_admin;

REVOKE REFERENCES (tenant_id, board_id, id) ON public.board_membership FROM supabase_admin;
GRANT REFERENCES (tenant_id, board_id, id) ON public.board_membership TO sara_migration_admin;

COMMIT;
