/**
 * Provider-aware AI runtime profiles and bindings.
 *
 * This creates the typed control-plane tables only. It does not change provider
 * request building, tool transcript handling, CoreEngine routing, or live prompt
 * execution.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.ai_runtime_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,

  profile_key TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT,

  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  protocol TEXT NOT NULL,

  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,

  max_tokens INTEGER,
  temperature NUMERIC,
  top_p NUMERIC,
  presence_penalty NUMERIC,
  frequency_penalty NUMERIC,

  response_format JSONB NOT NULL DEFAULT '{}'::jsonb,

  reasoning_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  reasoning_effort TEXT,

  thinking_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  thinking_config JSONB NOT NULL DEFAULT '{}'::jsonb,

  tool_mode TEXT NOT NULL DEFAULT 'auto' CHECK (
    tool_mode IN ('none', 'auto', 'required', 'provider_default')
  ),

  runtime_flags JSONB NOT NULL DEFAULT '{}'::jsonb,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (tenant_id, profile_key),
  CONSTRAINT ai_runtime_profile_response_format_object CHECK (jsonb_typeof(response_format) = 'object'),
  CONSTRAINT ai_runtime_profile_thinking_config_object CHECK (jsonb_typeof(thinking_config) = 'object'),
  CONSTRAINT ai_runtime_profile_runtime_flags_object CHECK (jsonb_typeof(runtime_flags) = 'object')
);

CREATE INDEX IF NOT EXISTS ai_runtime_profile_tenant_idx
  ON public.ai_runtime_profile (tenant_id);

CREATE INDEX IF NOT EXISTS ai_runtime_profile_provider_model_idx
  ON public.ai_runtime_profile (provider, model);

CREATE INDEX IF NOT EXISTS ai_runtime_profile_enabled_idx
  ON public.ai_runtime_profile (tenant_id, is_enabled);

CREATE TABLE IF NOT EXISTS public.ai_runtime_profile_binding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,

  runtime_key TEXT NOT NULL,

  scope_type TEXT NOT NULL CHECK (
    scope_type IN (
      'global',
      'user',
      'agent',
      'hat',
      'source',
      'recipe',
      'session'
    )
  ),

  scope_id UUID,

  profile_id UUID NOT NULL REFERENCES public.ai_runtime_profile(id) ON DELETE CASCADE,

  priority INTEGER NOT NULL DEFAULT 100,
  condition JSONB NOT NULL DEFAULT '{}'::jsonb,

  is_active BOOLEAN NOT NULL DEFAULT TRUE,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT ai_runtime_profile_binding_condition_object CHECK (jsonb_typeof(condition) = 'object')
);

CREATE INDEX IF NOT EXISTS ai_runtime_profile_binding_tenant_runtime_idx
  ON public.ai_runtime_profile_binding (tenant_id, runtime_key, is_active, priority);

CREATE INDEX IF NOT EXISTS ai_runtime_profile_binding_scope_idx
  ON public.ai_runtime_profile_binding (tenant_id, scope_type, scope_id);
`

export const down = `
DROP TABLE IF EXISTS public.ai_runtime_profile_binding;
DROP TABLE IF EXISTS public.ai_runtime_profile;
`
