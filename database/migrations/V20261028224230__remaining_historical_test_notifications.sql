-- DM22:37: two unread A4 test pages + fictitious Mara CV; also the already-read
-- A4 test page belongs to the same historical D6 test group. Exact reviewed IDs,
-- all created 2026-10-24; no runtime title matching or invented execution origin.
SET LOCAL lock_timeout = '2s';
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
SELECT set_config('app.user_id', '84485db2-0c69-411a-bb35-39eeb31349f1', true);
SELECT set_config('app.is_platform_admin', 'false', true);

-- FORCE RLS remains active; remove this exact-scope migration policy before commit.
CREATE POLICY historical_test_notification_remainder
ON public.user_notification
FOR ALL TO sara_migration_admin
USING (
  tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND tenant_id = public.app_current_tenant_id()
  AND user_id = public.app_current_user_id()
  AND id IN (
    '3b7b80b5-19c6-4d85-990f-3b07d183123f'::uuid,
    '39bd856d-d5a8-48ce-a674-eb903e4c9184'::uuid,
    '8bf60bac-9a10-4bb2-a1d1-27e84a6eae6b'::uuid,
    '42e9abc4-9cfa-49ad-be14-7c1f549080f1'::uuid
  )
);

UPDATE public.user_notification
SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
  'legacy_test', true,
  'legacy_test_decision', 'Fabian D6 / DM 2026-10-28 22:37Z'
)
WHERE tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND id IN (
    '3b7b80b5-19c6-4d85-990f-3b07d183123f'::uuid,
    '39bd856d-d5a8-48ce-a674-eb903e4c9184'::uuid,
    '8bf60bac-9a10-4bb2-a1d1-27e84a6eae6b'::uuid,
    '42e9abc4-9cfa-49ad-be14-7c1f549080f1'::uuid
  )
  AND metadata->>'origin' IS DISTINCT FROM 'acceptance'
  AND metadata->>'legacy_test' IS DISTINCT FROM 'true';

DROP POLICY historical_test_notification_remainder ON public.user_notification;
