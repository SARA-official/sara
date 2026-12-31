\set ON_ERROR_STOP on

BEGIN;

-- This privileged synthetic seed spans tenants; source triggers require explicit authority.
-- LOCAL context ends at COMMIT, before any runtime-role authorization test starts.
SELECT set_config('app.is_platform_admin', 'true', true);

INSERT INTO public.tenant (id, name, status, settings)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'SARA Synthetic Alpha', 'active', '{}'::jsonb),
  ('22222222-2222-4222-8222-222222222222', 'SARA Synthetic Beta', 'active', '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

INSERT INTO auth.users (
  id,
  aud,
  role,
  email,
  encrypted_password,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at
)
VALUES
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'authenticated',
    'authenticated',
    'platform-admin@test.example.com',
    '',
    '{"provider":"email","providers":["email"],"tenant_id":"11111111-1111-4111-8111-111111111111","platform_admin":true}'::jsonb,
    '{"full_name":"Synthetic Platform Admin","tenant_id":"11111111-1111-4111-8111-111111111111","role":"admin"}'::jsonb,
    NOW(),
    NOW()
  ),
  (
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    'authenticated',
    'authenticated',
    'tenant-admin@test.example.com',
    '',
    '{"provider":"email","providers":["email"],"tenant_id":"11111111-1111-4111-8111-111111111111"}'::jsonb,
    '{"full_name":"Synthetic Tenant Admin","tenant_id":"11111111-1111-4111-8111-111111111111","role":"admin"}'::jsonb,
    NOW(),
    NOW()
  ),
  (
    'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
    'authenticated',
    'authenticated',
    'member@test.example.com',
    '',
    '{"provider":"email","providers":["email"],"tenant_id":"11111111-1111-4111-8111-111111111111"}'::jsonb,
    '{"full_name":"Synthetic Member","tenant_id":"11111111-1111-4111-8111-111111111111","role":"user"}'::jsonb,
    NOW(),
    NOW()
  ),
  (
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
    'authenticated',
    'authenticated',
    'viewer@test.example.com',
    '',
    '{"provider":"email","providers":["email"],"tenant_id":"11111111-1111-4111-8111-111111111111"}'::jsonb,
    '{"full_name":"Synthetic Viewer","tenant_id":"11111111-1111-4111-8111-111111111111","role":"viewer"}'::jsonb,
    NOW(),
    NOW()
  ),
  (
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
    'authenticated',
    'authenticated',
    'beta-admin@test.example.com',
    '',
    '{"provider":"email","providers":["email"],"tenant_id":"22222222-2222-4222-8222-222222222222"}'::jsonb,
    '{"full_name":"Synthetic Beta Admin","tenant_id":"22222222-2222-4222-8222-222222222222","role":"admin"}'::jsonb,
    NOW(),
    NOW()
  )
ON CONFLICT (id) DO NOTHING;

DO $sara_confirm_fixture_users$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'auth.users'::pg_catalog.regclass
      AND attname = 'email_confirmed_at'
      AND NOT attisdropped
  ) THEN
    UPDATE auth.users
    SET email_confirmed_at = COALESCE(email_confirmed_at, NOW())
    WHERE id IN (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
    );
  ELSE
    UPDATE auth.users
    SET confirmed_at = COALESCE(confirmed_at, NOW())
    WHERE id IN (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
    );
  END IF;
END
$sara_confirm_fixture_users$;

INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
VALUES
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'platform-admin@test.example.com',
    'Synthetic Platform Admin',
    '11111111-1111-4111-8111-111111111111',
    'admin'
  ),
  (
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    'tenant-admin@test.example.com',
    'Synthetic Tenant Admin',
    '11111111-1111-4111-8111-111111111111',
    'admin'
  ),
  (
    'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
    'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
    'member@test.example.com',
    'Synthetic Member',
    '11111111-1111-4111-8111-111111111111',
    'user'
  ),
  (
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
    'viewer@test.example.com',
    'Synthetic Viewer',
    '11111111-1111-4111-8111-111111111111',
    'viewer'
  ),
  (
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
    'beta-admin@test.example.com',
    'Synthetic Beta Admin',
    '22222222-2222-4222-8222-222222222222',
    'admin'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.ai_policy (
  id,
  tenant_id,
  name,
  description,
  allowed_tools,
  data_scope,
  approval_rules,
  rate_limits,
  type,
  is_default,
  is_system
)
VALUES
  (
    '11111111-aaaa-4111-8111-111111111111',
    '11111111-1111-4111-8111-111111111111',
    'Synthetic Default Policy',
    'Dummy policy for isolated integration tests.',
    '[]'::jsonb,
    '{"contacts":[],"projects":[],"companies":[]}'::jsonb,
    '{}'::jsonb,
    '{}'::jsonb,
    'custom',
    TRUE,
    FALSE
  ),
  (
    '22222222-aaaa-4222-8222-222222222222',
    '22222222-2222-4222-8222-222222222222',
    'Synthetic Default Policy',
    'Dummy policy for cross-tenant negative tests.',
    '[]'::jsonb,
    '{"contacts":[],"projects":[],"companies":[]}'::jsonb,
    '{}'::jsonb,
    '{}'::jsonb,
    'custom',
    TRUE,
    FALSE
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.agent (
  id,
  name,
  role,
  capabilities,
  active_projects,
  tenant_id,
  status,
  created_by,
  agent_key,
  display_name,
  policy_id
)
VALUES
  (
    '11111111-bbbb-4111-8111-111111111111',
    'Synthetic Researcher',
    'planner',
    '{}'::jsonb,
    '[]'::jsonb,
    '11111111-1111-4111-8111-111111111111',
    'active',
    'system',
    'synthetic-researcher',
    'Synthetic Researcher',
    '11111111-aaaa-4111-8111-111111111111'
  ),
  (
    '22222222-bbbb-4222-8222-222222222222',
    'Synthetic Beta Researcher',
    'planner',
    '{}'::jsonb,
    '[]'::jsonb,
    '22222222-2222-4222-8222-222222222222',
    'active',
    'system',
    'synthetic-researcher',
    'Synthetic Beta Researcher',
    '22222222-aaaa-4222-8222-222222222222'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.person (
  id,
  tenant_id,
  first_name,
  last_name,
  contacts,
  metadata
)
VALUES
  (
    '11111111-cccc-4111-8111-111111111111',
    '11111111-1111-4111-8111-111111111111',
    'Synthetic',
    'Contact',
    '{"email":"contact-alpha@test.example.com"}'::jsonb,
    '{"fixture":true}'::jsonb
  ),
  (
    '22222222-cccc-4222-8222-222222222222',
    '22222222-2222-4222-8222-222222222222',
    'Synthetic',
    'Beta Contact',
    '{"email":"contact-beta@test.example.com"}'::jsonb,
    '{"fixture":true}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.company (id, tenant_id, name, contacts, metadata)
VALUES
  (
    '11111111-dddd-4111-8111-111111111111',
    '11111111-1111-4111-8111-111111111111',
    'Synthetic Alpha Company',
    '{}'::jsonb,
    '{"fixture":true}'::jsonb
  ),
  (
    '22222222-dddd-4222-8222-222222222222',
    '22222222-2222-4222-8222-222222222222',
    'Synthetic Beta Company',
    '{}'::jsonb,
    '{"fixture":true}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.system_prompts (id, content, version, is_active, tenant_id)
VALUES
  (
    '11111111-eeee-4111-8111-111111111111',
    'Synthetic prompt for isolated integration tests only.',
    1,
    TRUE,
    '11111111-1111-4111-8111-111111111111'
  ),
  (
    '22222222-eeee-4222-8222-222222222222',
    'Synthetic prompt for cross-tenant negative tests only.',
    1,
    TRUE,
    '22222222-2222-4222-8222-222222222222'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.object_ref (
  id,
  tenant_id,
  object_type,
  object_id,
  source_kind,
  source_hash,
  visibility_scope,
  privacy_flags,
  no_ai_usage,
  ai_enrichment_state
)
VALUES (
  '11111111-f111-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111111',
  'contact',
  '11111111-cccc-4111-8111-111111111111',
  'user_created',
  'synthetic-contact-alpha-v1',
  'tenant',
  '{}'::jsonb,
  FALSE,
  'pending'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.atomic_unit (
  id,
  tenant_id,
  subject_object_ref_id,
  primary_scope_object_ref_id,
  unit_type,
  label_key,
  label_schema_version,
  value_type,
  value_json,
  qualifier_schema_version,
  qualifiers_json,
  observed_at,
  semantic_fingerprint,
  canonical_meaning_hash,
  fingerprint_contract_version,
  creation_origin_kind,
  creation_origin_ref,
  creation_operation_id,
  sensitivity,
  retention_class
)
VALUES (
  '11111111-f222-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111111',
  '11111111-f111-4111-8111-111111111111',
  '11111111-f111-4111-8111-111111111111',
  'fact',
  'synthetic.fixture',
  1,
  'structured',
  '{"value":"dummy"}'::jsonb,
  1,
  '{}'::jsonb,
  NOW(),
  decode(repeat('11', 32), 'hex'),
  decode(repeat('22', 32), 'hex'),
  1,
  'integration_fixture',
  '11111111-f222-4111-8111-111111111112',
  '11111111-f222-4111-8111-111111111113',
  'internal',
  'object_project'
)
ON CONFLICT (id) DO NOTHING;

COMMIT;
