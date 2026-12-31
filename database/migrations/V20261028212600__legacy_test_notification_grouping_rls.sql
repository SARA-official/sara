-- Follow-up to V20261028193435; the applied original stays immutable.
-- FORCE RLS remains enabled. sara_migration_admin is NOINHERIT and is not a
-- member of sara_app, the sole existing policy target. Context alone sees zero rows.
-- This transaction-local policy lifetime grants only the migration principal
-- access to the same 63 reviewed rows in the exact tenant/user context.
-- Flyway runs each migration transactionally: failure rolls policy/data back;
-- success drops this policy before commit. No runtime policy, role or grant changes.
SET LOCAL lock_timeout = '2s';

SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
SELECT set_config('app.user_id', '84485db2-0c69-411a-bb35-39eeb31349f1', true);
SELECT set_config('app.is_platform_admin', 'false', true);

CREATE POLICY d6_legacy_test_notification_migration
ON public.user_notification
FOR ALL TO sara_migration_admin
USING (
  tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND tenant_id = public.app_current_tenant_id()
  AND user_id = public.app_current_user_id()
  AND metadata->>'origin' IS DISTINCT FROM 'acceptance'
  AND id IN (
      '91508ee0-5f08-48a7-86e4-6104bd8a402d'::uuid,
      'e5d033c6-c562-4a26-b7fa-99bbc2b1e917'::uuid,
      'f57a167c-dd36-4f20-a02d-d3d5bbc99fea'::uuid,
      '2887e34e-a47a-4523-b660-42ed9d20dd61'::uuid,
      '33a67686-ad54-4694-8aff-f4d7319b5f1e'::uuid,
      'bde2b484-2311-4e5e-b38a-a4eef6459017'::uuid,
      '761b8a1f-9f21-464b-8025-ce1859c3e934'::uuid,
      '9a87177c-6133-4617-8da9-bc1e904c3c66'::uuid,
      '30082738-8636-40db-87e5-2c6a136026cd'::uuid,
      '43b40d44-691f-4cf1-86d3-d6dfe63adea7'::uuid,
      'd09aa3c4-aff9-42ca-af5d-1320e0b8e3ca'::uuid,
      '1a2f6f9c-2990-4aef-b04d-9d3b58f1f8c0'::uuid,
      '32df16b2-f367-457c-8929-205543767121'::uuid,
      '70196374-2c73-46dc-b3a5-a5dd149f751e'::uuid,
      'f9cad648-d7ac-4436-99ad-05490d598bd1'::uuid,
      '11832037-aaf9-486b-918e-aafae1880b87'::uuid,
      'eaa61e55-785f-4dc1-817e-2dc1a0c676ad'::uuid,
      '87866e5f-26a8-421c-aa89-5d723d5cac2a'::uuid,
      '8352448a-2028-4d44-92a1-a9ce8e2ff5fd'::uuid,
      '67f0ff8e-37fb-468d-9474-4647225effa7'::uuid,
      '9b35a137-3467-4e62-9e75-75a0333555c9'::uuid,
      '35152594-c857-4230-91b2-b3863196d4e2'::uuid,
      'fcfd5ee9-6698-4b62-9ae5-cbc841b603e8'::uuid,
      '6c2e2025-cf5c-4cf3-a815-6a6666358a40'::uuid,
      '8ac39899-7140-45f9-a533-7b7c14ae3fe6'::uuid,
      '87f9efcf-cd5f-4d1d-b092-e03e7c8067aa'::uuid,
      '82dfbdc2-0e42-46a1-b62f-0698cdedb911'::uuid,
      '29e1866e-7355-4050-82c2-7a4c955fd615'::uuid,
      '190e3d94-5ade-4b63-b219-3342dd1fd2a5'::uuid,
      '1f1ddcae-bd56-4ec8-964d-ca9076f3ec90'::uuid,
      '05f97333-e1af-44a2-8386-665a655f313a'::uuid,
      'a74c8155-925c-4dd9-9c49-4cf3d5a1fe16'::uuid,
      'beb6dac7-d578-4bf1-90a6-208d42ea67f5'::uuid,
      '0902990b-7caf-4674-8748-7a873d6e6a29'::uuid,
      '20fdd0f6-f863-4127-b87d-b2f9e368a6af'::uuid,
      '95b973cf-2103-4182-811b-c3ec6c4106df'::uuid,
      '1614e4ba-dc0e-4ef4-9880-8a0825db301f'::uuid,
      'd6f5add3-5a47-4dd6-80a4-413f9cab6ce9'::uuid,
      '65321e90-8cf0-4c7f-b497-e8f74bc4a654'::uuid,
      'a2450965-b49b-4e32-bef9-8705984442f4'::uuid,
      '0c241c57-02d8-4fa0-829e-4d7500ffffb7'::uuid,
      'aa9e7ce6-5a1d-4e59-ab63-3189b525385c'::uuid,
      '11ca5f7e-6f0d-4f7e-a196-b5be73398c05'::uuid,
      'ccb0bdcf-4249-41de-adf8-8d392bbf33e6'::uuid,
      '474173a5-5881-4414-ac56-e3a335dd072e'::uuid,
      '7f67c0aa-1dfa-40ce-9ab2-d85ad5da7496'::uuid,
      '4d3bcc9c-8f88-41df-bbe8-20f258928892'::uuid,
      '9b5b6273-dfd5-4453-97cd-6236b8095373'::uuid,
      '24bc89a0-99ee-4239-808e-6b3ae3f09017'::uuid,
      'c042e719-d604-43e0-99e0-d3599ae16914'::uuid,
      'de6134a9-052a-483f-b7b0-5dc76b809304'::uuid,
      'f4612cfa-b3f8-4424-b798-313d658658ca'::uuid,
      '2693940a-5dab-4f0c-a36b-125990a4cbd6'::uuid,
      'c41150f2-d011-4b3d-af54-28cd130e8231'::uuid,
      'c1f6063b-8960-49b9-947e-d4109a6eed5a'::uuid,
      '0c731e26-a6f4-4689-9141-a325567727ec'::uuid,
      '986afec2-d85e-4969-90e7-69eff5a644f1'::uuid,
      'f74655d5-f624-4ac0-b378-dce55ae28f60'::uuid,
      '27f2573c-82f5-4da5-89e9-ca261880b79e'::uuid,
      '2c4a30ff-e0ff-41e5-ba64-debdc3970fa0'::uuid,
      'e6098743-6ec0-4a18-8b7e-555ca29fd9ec'::uuid,
      '83e70642-11f2-4e10-8dc6-1c882e3bf0b6'::uuid,
      'c24c7c99-714d-4f8f-9f57-fb8fad5c3ebf'::uuid
  )
);

UPDATE public.user_notification
SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
  'legacy_test', true,
  'legacy_test_decision', 'Fabian D6 2026-10-28'
)
WHERE tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
  AND user_id = '84485db2-0c69-411a-bb35-39eeb31349f1'::uuid
  AND metadata->>'origin' IS DISTINCT FROM 'acceptance'
  AND id IN (
    '91508ee0-5f08-48a7-86e4-6104bd8a402d'::uuid,
    'e5d033c6-c562-4a26-b7fa-99bbc2b1e917'::uuid,
    'f57a167c-dd36-4f20-a02d-d3d5bbc99fea'::uuid,
    '2887e34e-a47a-4523-b660-42ed9d20dd61'::uuid,
    '33a67686-ad54-4694-8aff-f4d7319b5f1e'::uuid,
    'bde2b484-2311-4e5e-b38a-a4eef6459017'::uuid,
    '761b8a1f-9f21-464b-8025-ce1859c3e934'::uuid,
    '9a87177c-6133-4617-8da9-bc1e904c3c66'::uuid,
    '30082738-8636-40db-87e5-2c6a136026cd'::uuid,
    '43b40d44-691f-4cf1-86d3-d6dfe63adea7'::uuid,
    'd09aa3c4-aff9-42ca-af5d-1320e0b8e3ca'::uuid,
    '1a2f6f9c-2990-4aef-b04d-9d3b58f1f8c0'::uuid,
    '32df16b2-f367-457c-8929-205543767121'::uuid,
    '70196374-2c73-46dc-b3a5-a5dd149f751e'::uuid,
    'f9cad648-d7ac-4436-99ad-05490d598bd1'::uuid,
    '11832037-aaf9-486b-918e-aafae1880b87'::uuid,
    'eaa61e55-785f-4dc1-817e-2dc1a0c676ad'::uuid,
    '87866e5f-26a8-421c-aa89-5d723d5cac2a'::uuid,
    '8352448a-2028-4d44-92a1-a9ce8e2ff5fd'::uuid,
    '67f0ff8e-37fb-468d-9474-4647225effa7'::uuid,
    '9b35a137-3467-4e62-9e75-75a0333555c9'::uuid,
    '35152594-c857-4230-91b2-b3863196d4e2'::uuid,
    'fcfd5ee9-6698-4b62-9ae5-cbc841b603e8'::uuid,
    '6c2e2025-cf5c-4cf3-a815-6a6666358a40'::uuid,
    '8ac39899-7140-45f9-a533-7b7c14ae3fe6'::uuid,
    '87f9efcf-cd5f-4d1d-b092-e03e7c8067aa'::uuid,
    '82dfbdc2-0e42-46a1-b62f-0698cdedb911'::uuid,
    '29e1866e-7355-4050-82c2-7a4c955fd615'::uuid,
    '190e3d94-5ade-4b63-b219-3342dd1fd2a5'::uuid,
    '1f1ddcae-bd56-4ec8-964d-ca9076f3ec90'::uuid,
    '05f97333-e1af-44a2-8386-665a655f313a'::uuid,
    'a74c8155-925c-4dd9-9c49-4cf3d5a1fe16'::uuid,
    'beb6dac7-d578-4bf1-90a6-208d42ea67f5'::uuid,
    '0902990b-7caf-4674-8748-7a873d6e6a29'::uuid,
    '20fdd0f6-f863-4127-b87d-b2f9e368a6af'::uuid,
    '95b973cf-2103-4182-811b-c3ec6c4106df'::uuid,
    '1614e4ba-dc0e-4ef4-9880-8a0825db301f'::uuid,
    'd6f5add3-5a47-4dd6-80a4-413f9cab6ce9'::uuid,
    '65321e90-8cf0-4c7f-b497-e8f74bc4a654'::uuid,
    'a2450965-b49b-4e32-bef9-8705984442f4'::uuid,
    '0c241c57-02d8-4fa0-829e-4d7500ffffb7'::uuid,
    'aa9e7ce6-5a1d-4e59-ab63-3189b525385c'::uuid,
    '11ca5f7e-6f0d-4f7e-a196-b5be73398c05'::uuid,
    'ccb0bdcf-4249-41de-adf8-8d392bbf33e6'::uuid,
    '474173a5-5881-4414-ac56-e3a335dd072e'::uuid,
    '7f67c0aa-1dfa-40ce-9ab2-d85ad5da7496'::uuid,
    '4d3bcc9c-8f88-41df-bbe8-20f258928892'::uuid,
    '9b5b6273-dfd5-4453-97cd-6236b8095373'::uuid,
    '24bc89a0-99ee-4239-808e-6b3ae3f09017'::uuid,
    'c042e719-d604-43e0-99e0-d3599ae16914'::uuid,
    'de6134a9-052a-483f-b7b0-5dc76b809304'::uuid,
    'f4612cfa-b3f8-4424-b798-313d658658ca'::uuid,
    '2693940a-5dab-4f0c-a36b-125990a4cbd6'::uuid,
    'c41150f2-d011-4b3d-af54-28cd130e8231'::uuid,
    'c1f6063b-8960-49b9-947e-d4109a6eed5a'::uuid,
    '0c731e26-a6f4-4689-9141-a325567727ec'::uuid,
    '986afec2-d85e-4969-90e7-69eff5a644f1'::uuid,
    'f74655d5-f624-4ac0-b378-dce55ae28f60'::uuid,
    '27f2573c-82f5-4da5-89e9-ca261880b79e'::uuid,
    '2c4a30ff-e0ff-41e5-ba64-debdc3970fa0'::uuid,
    'e6098743-6ec0-4a18-8b7e-555ca29fd9ec'::uuid,
    '83e70642-11f2-4e10-8dc6-1c882e3bf0b6'::uuid,
    'c24c7c99-714d-4f8f-9f57-fb8fad5c3ebf'::uuid
  )
  AND NOT (COALESCE(metadata, '{}'::jsonb) @> jsonb_build_object(
    'legacy_test', true, 'legacy_test_decision', 'Fabian D6 2026-10-28'
  ));

DROP POLICY d6_legacy_test_notification_migration ON public.user_notification;
