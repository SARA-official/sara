export const up = `
ALTER TABLE IF EXISTS user_preferences
  ALTER COLUMN default_model SET DEFAULT 'deepseek-v4-flash';

UPDATE user_preferences
SET default_model = 'deepseek-v4-flash',
    updated_at = NOW()
WHERE default_model IS NULL
   OR btrim(default_model) = ''
   OR lower(default_model) IN (
     'claude-3-5-sonnet-20241022',
     'gpt-4o-mini',
     'gpt-4.1',
     'gpt-4.1-mini',
     'deepseek-chat'
   );

UPDATE user_api_keys
SET provider_name = 'deepseek',
    updated_at = NOW()
WHERE lower(provider_name) = 'deepseek'
  AND provider_name <> 'deepseek';

UPDATE user_settings
SET value = jsonb_set(
      jsonb_set(value, '{ai_model_mode}', to_jsonb('workspace_default'::text), true),
      '{ai_model}',
      to_jsonb(''::text),
      true
    ),
    updated_at = NOW()
WHERE key = 'email_triage'
  AND (
    lower(coalesce(value->>'ai_model', '')) IN (
      '',
      'claude-3-5-sonnet-20241022',
      'gpt-4o-mini',
      'gpt-4.1',
      'gpt-4.1-mini',
      'deepseek-chat'
    )
    OR (
      value->>'ai_model_mode' = 'custom'
      AND btrim(coalesce(value->>'ai_model', '')) = ''
    )
  );

UPDATE knowledge_recipe
SET selected_model = NULL,
    updated_at = NOW()
WHERE selected_model IS NOT NULL
  AND lower(selected_model) IN (
    'claude-3-5-sonnet-20241022',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-4.1-mini',
    'deepseek-chat'
  );

UPDATE calendar_settings
SET calendar_enrichment_model = NULL,
    updated_at = NOW()
WHERE calendar_enrichment_model IS NOT NULL
  AND lower(calendar_enrichment_model) IN (
    'claude-3-5-sonnet-20241022',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-4.1-mini',
    'deepseek-chat'
  );

DELETE FROM agent_model_config
WHERE lower(model) IN (
  'claude-3-5-sonnet-20241022',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'deepseek-chat'
);
`

export const down = `
ALTER TABLE IF EXISTS user_preferences
  ALTER COLUMN default_model SET DEFAULT 'claude-3-5-sonnet-20241022';
`
