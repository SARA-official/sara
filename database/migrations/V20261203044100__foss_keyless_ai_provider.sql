ALTER TABLE public.tenant_api_keys
  ADD COLUMN auth_mode text NOT NULL DEFAULT 'api_key',
  ALTER COLUMN key_encrypted DROP NOT NULL,
  ALTER COLUMN key_iv DROP NOT NULL,
  ALTER COLUMN key_salt DROP NOT NULL,
  ALTER COLUMN key_tag DROP NOT NULL,
  ADD CONSTRAINT tenant_api_keys_auth_material_check CHECK (
    (auth_mode = 'api_key' AND key_encrypted IS NOT NULL AND key_iv IS NOT NULL
      AND key_salt IS NOT NULL AND key_tag IS NOT NULL)
    OR
    (auth_mode = 'none' AND provider = 'openai' AND provider_type = 'openai' AND base_url IS NOT NULL
      AND key_encrypted IS NULL AND key_iv IS NULL AND key_salt IS NULL AND key_tag IS NULL
      AND key_last_four IS NULL AND key_version IS NULL)
  );
