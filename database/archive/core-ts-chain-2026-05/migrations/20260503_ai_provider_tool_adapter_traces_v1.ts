/**
 * Provider-specific AI tool adapter trace tables.
 *
 * Stores sanitized request/response/tool summaries for the canonical AI runtime
 * gateway. Raw chain-of-thought and raw provider payload storage are intentionally
 * outside this migration and disabled by default.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.ai_call_trace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,

  trace_id UUID NOT NULL,
  runtime_key TEXT NOT NULL,

  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  protocol TEXT NOT NULL,

  profile_id UUID,
  binding_id UUID,

  status TEXT NOT NULL CHECK (
    status IN ('success', 'error', 'tool_calls', 'incomplete')
  ),

  stop_reason TEXT,

  request_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  protocol_state_summary JSONB NOT NULL DEFAULT '{}'::jsonb,

  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_tokens INTEGER,

  error JSONB,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT ai_call_trace_request_summary_object CHECK (jsonb_typeof(request_summary) = 'object'),
  CONSTRAINT ai_call_trace_response_summary_object CHECK (jsonb_typeof(response_summary) = 'object'),
  CONSTRAINT ai_call_trace_protocol_state_summary_object CHECK (jsonb_typeof(protocol_state_summary) = 'object')
);

CREATE INDEX IF NOT EXISTS ai_call_trace_tenant_created_idx
  ON public.ai_call_trace (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_call_trace_trace_idx
  ON public.ai_call_trace (tenant_id, trace_id);

CREATE INDEX IF NOT EXISTS ai_call_trace_runtime_idx
  ON public.ai_call_trace (tenant_id, runtime_key, created_at DESC);

CREATE TABLE IF NOT EXISTS public.ai_tool_call_trace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  ai_call_trace_id UUID REFERENCES public.ai_call_trace(id) ON DELETE CASCADE,

  trace_id UUID NOT NULL,

  tool_call_id TEXT NOT NULL,
  provider_call_id TEXT,

  tool_name TEXT NOT NULL,

  raw_arguments TEXT,
  normalized_arguments JSONB,
  result_summary JSONB,

  validation_status TEXT NOT NULL CHECK (
    validation_status IN ('valid', 'normalized', 'invalid')
  ),

  execution_status TEXT NOT NULL CHECK (
    execution_status IN ('success', 'failed', 'skipped')
  ),

  error JSONB,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT ai_tool_call_trace_normalized_arguments_object CHECK (
    normalized_arguments IS NULL OR jsonb_typeof(normalized_arguments) = 'object'
  ),
  CONSTRAINT ai_tool_call_trace_result_summary_object CHECK (
    result_summary IS NULL OR jsonb_typeof(result_summary) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS ai_tool_call_trace_tenant_created_idx
  ON public.ai_tool_call_trace (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_tool_call_trace_trace_idx
  ON public.ai_tool_call_trace (tenant_id, trace_id);

CREATE INDEX IF NOT EXISTS ai_tool_call_trace_tool_idx
  ON public.ai_tool_call_trace (tenant_id, tool_name, created_at DESC);
`

export const down = `
DROP TABLE IF EXISTS public.ai_tool_call_trace;
DROP TABLE IF EXISTS public.ai_call_trace;
`
