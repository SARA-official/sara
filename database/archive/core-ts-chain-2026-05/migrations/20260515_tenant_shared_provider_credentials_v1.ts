import { randomUUID } from 'node:crypto'
import { Kysely, sql } from 'kysely'
import { encryptApiKey, getKeyLastFour } from '../lib/encryption'

type SearchKeyRow = {
  id: string
  tenant_id: string
  user_id: string
  key: string
  value_encrypted: string | null
  created_at: string
  updated_at: string
  provider_preference: string | null
}

function normalizeSearchProvider(row: SearchKeyRow): 'brave' | 'serper' | null {
  if (row.key === 'search_api_key_brave') return 'brave'
  if (row.key === 'search_api_key_serper') return 'serper'
  if (row.key !== 'search_api_key') return null

  return row.provider_preference?.trim().toLowerCase() === 'serper' ? 'serper' : 'brave'
}

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS public.tenant_api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      base_url TEXT NULL,
      key_encrypted TEXT NOT NULL,
      key_iv TEXT NOT NULL,
      key_salt TEXT NOT NULL,
      key_tag TEXT NOT NULL,
      key_last_four VARCHAR(4),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      last_used_at TIMESTAMPTZ NULL,
      created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
      updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT tenant_api_keys_provider_name_lower CHECK (provider_name = lower(provider_name)),
      CONSTRAINT tenant_api_keys_provider_type_lower CHECK (provider_type = lower(provider_type)),
      CONSTRAINT tenant_api_keys_provider_lower CHECK (provider = lower(provider)),
      CONSTRAINT tenant_api_keys_tenant_provider_unique UNIQUE (tenant_id, provider_name)
    );

    CREATE INDEX IF NOT EXISTS idx_tenant_api_keys_tenant_id
      ON public.tenant_api_keys (tenant_id);
    CREATE INDEX IF NOT EXISTS idx_tenant_api_keys_active
      ON public.tenant_api_keys (tenant_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_tenant_api_keys_provider_lookup
      ON public.tenant_api_keys (tenant_id, provider_name, provider_type, is_active);

    CREATE TABLE IF NOT EXISTS public.tenant_settings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
      updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT tenant_settings_tenant_key_unique UNIQUE (tenant_id, key)
    );

    CREATE INDEX IF NOT EXISTS idx_tenant_settings_tenant_id
      ON public.tenant_settings (tenant_id);

    ALTER TABLE public.tenant_api_keys ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.tenant_api_keys FORCE ROW LEVEL SECURITY;
    ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.tenant_settings FORCE ROW LEVEL SECURITY;

    REVOKE ALL ON TABLE public.tenant_api_keys FROM anon;
    REVOKE ALL ON TABLE public.tenant_api_keys FROM authenticated;
    REVOKE ALL ON TABLE public.tenant_settings FROM anon;
    REVOKE ALL ON TABLE public.tenant_settings FROM authenticated;

    DROP POLICY IF EXISTS tenant_api_keys_privileged_only ON public.tenant_api_keys;
    CREATE POLICY tenant_api_keys_privileged_only ON public.tenant_api_keys
      FOR ALL
      USING (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]))
      WITH CHECK (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));

    DROP POLICY IF EXISTS tenant_settings_privileged_only ON public.tenant_settings;
    CREATE POLICY tenant_settings_privileged_only ON public.tenant_settings
      FOR ALL
      USING (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]))
      WITH CHECK (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));

    INSERT INTO public.tenant_api_keys (
      id,
      tenant_id,
      provider,
      provider_type,
      provider_name,
      base_url,
      key_encrypted,
      key_iv,
      key_salt,
      key_tag,
      key_last_four,
      is_active,
      last_used_at,
      created_by,
      updated_by,
      created_at,
      updated_at
    )
    SELECT
      uak.id,
      uak.tenant_id,
      lower(coalesce(uak.provider, uak.provider_type, uak.provider_name)),
      lower(coalesce(uak.provider_type, uak.provider, uak.provider_name)),
      lower(coalesce(uak.provider_name, uak.provider_type, uak.provider)),
      uak.base_url,
      uak.key_encrypted,
      uak.key_iv,
      uak.key_salt,
      uak.key_tag,
      uak.key_last_four,
      uak.is_active,
      uak.last_used_at,
      uak.user_id,
      uak.user_id,
      uak.created_at,
      uak.updated_at
    FROM public.user_api_keys uak
    WHERE uak.tenant_id IS NOT NULL
      AND uak.is_active = TRUE
    ON CONFLICT (tenant_id, provider_name) DO UPDATE
    SET
      provider = EXCLUDED.provider,
      provider_type = EXCLUDED.provider_type,
      base_url = EXCLUDED.base_url,
      key_encrypted = EXCLUDED.key_encrypted,
      key_iv = EXCLUDED.key_iv,
      key_salt = EXCLUDED.key_salt,
      key_tag = EXCLUDED.key_tag,
      key_last_four = EXCLUDED.key_last_four,
      is_active = EXCLUDED.is_active,
      last_used_at = EXCLUDED.last_used_at,
      updated_by = EXCLUDED.updated_by,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at;

    INSERT INTO public.tenant_settings (
      tenant_id,
      key,
      value,
      created_by,
      updated_by,
      created_at,
      updated_at
    )
    SELECT DISTINCT ON (us.tenant_id)
      us.tenant_id,
      'search_provider',
      CASE
        WHEN jsonb_typeof(us.value) = 'object' THEN us.value
        ELSE '{}'::jsonb
      END,
      us.user_id,
      us.user_id,
      us.created_at,
      us.updated_at
    FROM public.user_settings us
    WHERE us.key = 'search_provider'
      AND us.tenant_id IS NOT NULL
    ORDER BY us.tenant_id, us.updated_at DESC
    ON CONFLICT (tenant_id, key) DO UPDATE
    SET
      value = EXCLUDED.value,
      updated_by = EXCLUDED.updated_by,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at;

    INSERT INTO public.tenant_settings (
      tenant_id,
      key,
      value,
      created_by,
      updated_by,
      created_at,
      updated_at
    )
    SELECT DISTINCT ON (up.tenant_id)
      up.tenant_id,
      'ai_runtime',
      jsonb_strip_nulls(
        jsonb_build_object('default_model', pref.default_model)
      ) || COALESCE(
        CASE
          WHEN jsonb_typeof(pref.additional_preferences->'ai_runtime') = 'object'
          THEN pref.additional_preferences->'ai_runtime'
          ELSE '{}'::jsonb
        END,
        '{}'::jsonb
      ),
      pref.user_id,
      pref.user_id,
      pref.created_at,
      pref.updated_at
    FROM public.user_preferences pref
    JOIN public.user_profiles up ON up.user_id = pref.user_id
    WHERE up.tenant_id IS NOT NULL
    ORDER BY up.tenant_id, pref.updated_at DESC
    ON CONFLICT (tenant_id, key) DO UPDATE
    SET
      value = EXCLUDED.value,
      updated_by = EXCLUDED.updated_by,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at;

    INSERT INTO public.tenant_settings (
      tenant_id,
      key,
      value,
      created_at,
      updated_at
    )
    SELECT
      t.id,
      'allow_env_provider_fallbacks',
      '{"enabled": false}'::jsonb,
      NOW(),
      NOW()
    FROM public.tenant t
    ON CONFLICT (tenant_id, key) DO NOTHING;

    INSERT INTO public.integration_oauth_client_config (
      scope,
      tenant_id,
      provider,
      client_id,
      client_secret_ciphertext,
      redirect_uri,
      oauth_tenant_id,
      is_active,
      created_by,
      updated_by,
      created_at,
      updated_at
    )
    SELECT DISTINCT ON (provider)
      'platform',
      NULL,
      provider,
      client_id,
      client_secret_ciphertext,
      redirect_uri,
      oauth_tenant_id,
      is_active,
      created_by,
      updated_by,
      created_at,
      updated_at
    FROM public.integration_oauth_client_config
    WHERE scope = 'tenant'
      AND is_active = TRUE
    ORDER BY provider, updated_at DESC
    ON CONFLICT DO NOTHING;
  `.execute(db)

  const rows = (
    await sql<SearchKeyRow>`
      SELECT
        us.id,
        us.tenant_id,
        us.user_id,
        us.key,
        us.value_encrypted,
        us.created_at::text AS created_at,
        us.updated_at::text AS updated_at,
        pref.value->>'provider' AS provider_preference
      FROM public.user_settings us
      LEFT JOIN public.user_settings pref
        ON pref.tenant_id = us.tenant_id
       AND pref.user_id = us.user_id
       AND pref.key = 'search_provider'
      WHERE us.key IN ('search_api_key', 'search_api_key_brave', 'search_api_key_serper')
        AND us.tenant_id IS NOT NULL
        AND us.value_encrypted IS NOT NULL
        AND btrim(us.value_encrypted) <> ''
      ORDER BY us.tenant_id, us.user_id, us.key, us.updated_at DESC
    `.execute(db)
  ).rows

  const specificByTenantUserProvider = new Set(
    rows
      .filter((row) => row.key === 'search_api_key_brave' || row.key === 'search_api_key_serper')
      .map((row) => `${row.tenant_id}:${row.user_id}:${normalizeSearchProvider(row)}`)
  )

  for (const row of rows) {
    const provider = normalizeSearchProvider(row)
    if (!provider || !row.value_encrypted?.trim()) continue

    if (
      row.key === 'search_api_key' &&
      specificByTenantUserProvider.has(`${row.tenant_id}:${row.user_id}:${provider}`)
    ) {
      continue
    }

    const encrypted = encryptApiKey(row.value_encrypted.trim())
    await db
      .insertInto('tenant_api_keys')
      .values({
        id: randomUUID(),
        tenant_id: row.tenant_id,
        provider,
        provider_type: provider,
        provider_name: provider,
        base_url: provider === 'serper' ? 'https://google.serper.dev' : null,
        key_encrypted: encrypted.encrypted,
        key_iv: encrypted.iv,
        key_salt: encrypted.salt,
        key_tag: encrypted.tag,
        key_last_four: getKeyLastFour(row.value_encrypted.trim()),
        is_active: true,
        last_used_at: null,
        created_by: row.user_id,
        updated_by: row.user_id,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'provider_name']).doUpdateSet({
          provider,
          provider_type: provider,
          base_url: provider === 'serper' ? 'https://google.serper.dev' : null,
          key_encrypted: encrypted.encrypted,
          key_iv: encrypted.iv,
          key_salt: encrypted.salt,
          key_tag: encrypted.tag,
          key_last_four: getKeyLastFour(row.value_encrypted!.trim()),
          is_active: true,
          updated_by: row.user_id,
          created_at: row.created_at,
          updated_at: row.updated_at,
        })
      )
      .execute()
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    DROP TABLE IF EXISTS public.tenant_api_keys;
    DROP TABLE IF EXISTS public.tenant_settings;
  `.execute(db)
}
