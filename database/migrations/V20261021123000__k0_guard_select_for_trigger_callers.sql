-- The K0 fences evaluate EXISTS (... atomic_unit_credential_purge_guard ...) inside a CASE that is
-- only true for sara_migration_admin.  PostgreSQL still checks SELECT on every relation of that
-- expression for the invoking role, so ordinary writers (knowledge records, candidate status)
-- failed with 42501.  FORCE RLS with a policy only for sara_migration_admin keeps the table empty
-- for these roles; the grant only satisfies the permission check.
SET LOCAL lock_timeout = '2s';

GRANT SELECT ON public.atomic_unit_credential_purge_guard TO sara_app, service_role;
