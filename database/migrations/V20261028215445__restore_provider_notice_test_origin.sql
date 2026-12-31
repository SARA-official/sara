-- DM 21:44: exact provider warning traced to a persisted acceptance source.
-- Attempt 0caf893d-dacb-4442-b499-18d6ad4c8525 -> message 5122f1f2 -> run 0a01cebf.
-- Run origin=acceptance, test_actor=lane:w3a-kern2. Preserve its recovered text/state.
-- As in the D6 follow-up: FORCE RLS stays active; temporary policy only for this row.
SET LOCAL lock_timeout = '2s';
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
SELECT set_config('app.user_id', '84485db2-0c69-411a-bb35-39eeb31349f1', true);
SELECT set_config('app.is_platform_admin', 'false', true);

CREATE POLICY provider_notice_origin_migration
ON public.user_notification
FOR ALL TO sara_migration_admin
USING (
  tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND tenant_id = public.app_current_tenant_id()
  AND user_id = public.app_current_user_id()
  AND id = '74f2794d-100b-4b70-b5d5-af1b20ea9805'::uuid
);

UPDATE public.user_notification
SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
  'origin', 'acceptance',
  'test_actor', 'lane:w3a-kern2',
  'source_message_id', '5122f1f2-ebcb-4269-8aa1-51c5ca205666',
  'source_run_id', '0a01cebf-cad6-4f85-bd7d-db8d7cf3d899'
)
WHERE tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND id = '74f2794d-100b-4b70-b5d5-af1b20ea9805'::uuid
  AND type = 'provider.key_issue'
  AND metadata->>'provider' = 'openai'
  AND metadata->>'workload' = 'prepared.query_embedding'
  AND metadata->>'origin' IS NULL;

DROP POLICY provider_notice_origin_migration ON public.user_notification;
