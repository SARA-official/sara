-- Align the sara_app RLS policy on public.email_message with the tenant-access
-- pattern every other email pipeline table already uses.
--
-- Before this migration, email_message was the only table in the schema whose
-- sara_app_tenant_isolation policy required strict session-tenant equality
-- (tenant_id = app_current_tenant_id()). email_qualification, email_semantic,
-- email_lane_d_result, prepared_feed_item and integration_account all use
-- app_can_access_tenant(tenant_id), which additionally admits the worker's
-- platform-context sessions. The strict variant made every Heartbeat email lane
-- discovery (email.spam_scan, email.gate, email.enrich, feed.materialize) return
-- zero rows for the cross-tenant worker connection, so the inbound email
-- pipeline could never run from the worker. Measured on dev 2026-08-10:
-- identical discovery SQL returned 3,380 rows as postgres and 0 rows as
-- sara_app with platform-admin context.
--
-- Tenant isolation is unchanged in strength: app_can_access_tenant() grants
-- access only for a matching session tenant or an explicit platform-admin
-- context, exactly as on the sibling tables.
--
-- History: authored 2026-08-10 as 20260810000000_* on wip/email-message-rls-migration-v2
-- while the v2 chain was frozen behind the AU4 pending child; the policy change itself
-- was applied to the live database with operator approval on 2026-08-10 (commit 944693ce).
-- Renumbered to 20260814000000 to join the chain behind 20260813000000_chat_messages_semantic.
-- Applying it over an already-aligned database is a no-op by construction (DROP IF EXISTS +
-- CREATE + exact verification); the governed apply path expects the strict pre-state, which
-- the drift-revert step restores immediately before the apply window.

DO $email_message_worker_rls_alignment$
BEGIN
  IF to_regclass('public.email_message') IS NULL THEN
    RAISE EXCEPTION 'public.email_message does not exist';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION 'public.app_can_access_tenant(uuid) does not exist';
  END IF;

  DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.email_message;

  CREATE POLICY sara_app_tenant_isolation ON public.email_message
    FOR ALL TO sara_app
    USING (public.app_can_access_tenant(tenant_id))
    WITH CHECK (public.app_can_access_tenant(tenant_id));

  -- pg_get_expr qualifies function names by visibility, so the literal
  -- comparison below is only deterministic with a pinned deparse context.
  -- The governed v2 runner already pins exactly this search_path; pinning it
  -- transaction-locally here makes the verification hold in every harness
  -- that applies the forward chain (e.g. the CI product-invariant rehearsal).
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy
    WHERE polrelid = 'public.email_message'::regclass
      AND polname = 'sara_app_tenant_isolation'
      AND pg_catalog.pg_get_expr(polqual, polrelid) = 'app_can_access_tenant(tenant_id)'
  ) THEN
    RAISE EXCEPTION 'sara_app_tenant_isolation on public.email_message was not aligned';
  END IF;
END
$email_message_worker_rls_alignment$;
