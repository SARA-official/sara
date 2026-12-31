-- 24.5: all-tenant recovery calls write one row into the existing audit journal (public.audit_activity).
-- The journal has no place for the call parameters, the affected tenant ids or the outcome, so it gets
-- one nullable jsonb column. Additive and metadata-only: no default, no rewrite, no data change; the
-- ALTER on the partitioned parent adds the column to every existing and future partition. The existing
-- sara_app INSERT/SELECT grant and the sara_app_tenant_isolation policy already cover it.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.audit_activity ADD COLUMN IF NOT EXISTS detail jsonb;
