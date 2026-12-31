SET LOCAL lock_timeout = '2s';

-- Package3 migration r. Root applies this before publishing the Lane E consumer.
-- Model judgment only: no prompt, body excerpt, raw response, credentials or rewritten A-D row.
CREATE TABLE public.email_lane_e_result (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_id uuid NOT NULL,
  user_id uuid NOT NULL,
  lane_version text NOT NULL,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  runtime_hash text NOT NULL CHECK (runtime_hash ~ '^[0-9a-f]{64}$'),
  lane_d_config_hash text NOT NULL,
  decision_status text NOT NULL CHECK (decision_status IN ('complete','unclear','unavailable')),
  intent text CHECK (intent IN ('wants_to_buy_from_us','wants_to_sell_to_us','spam','automated','other')),
  probability double precision CHECK (probability BETWEEN 0 AND 1),
  importance_override text CHECK (importance_override IN ('high','low')),
  provider text,
  model text,
  runtime_key text NOT NULL,
  excerpt_chars integer NOT NULL CHECK (excerpt_chars BETWEEN 0 AND 600),
  available_text_chars integer NOT NULL CHECK (available_text_chars >= excerpt_chars),
  total_text_chars integer CHECK (total_text_chars >= available_text_chars),
  excerpt_incomplete boolean NOT NULL,
  text_source text NOT NULL CHECK (text_source IN ('body_clean_text','snippet','none')),
  error_code text,
  processed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_lane_e_result_message_tenant_fkey
    FOREIGN KEY (tenant_id,email_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT email_lane_e_result_input_runtime_unique
    UNIQUE (tenant_id,email_id,user_id,lane_version,input_hash,runtime_hash),
  CONSTRAINT email_lane_e_result_judgment_state CHECK (
    (decision_status='unavailable' AND intent IS NULL AND probability IS NULL AND importance_override IS NULL AND error_code IS NOT NULL)
    OR (decision_status='unclear' AND intent IS NOT NULL AND probability IS NOT NULL AND probability<0.6 AND importance_override IS NULL AND error_code IS NULL)
    OR (decision_status='complete' AND intent IS NOT NULL AND probability IS NOT NULL AND probability>=0.6 AND error_code IS NULL)
  ),
  CONSTRAINT email_lane_e_result_importance_intent CHECK (
    importance_override IS NULL OR (importance_override='high' AND intent='wants_to_buy_from_us')
    OR (importance_override='low' AND intent IN ('wants_to_sell_to_us','spam','automated'))
  )
);
ALTER TABLE public.email_lane_e_result OWNER TO sara_migration_admin;
ALTER TABLE public.email_lane_e_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_lane_e_result FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_lane_e_result
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_lane_e_result TO sara_app, service_role;
CREATE INDEX idx_email_lane_e_result_email_processed
  ON public.email_lane_e_result (tenant_id,email_id,processed_at DESC,created_at DESC);
COMMENT ON TABLE public.email_lane_e_result IS
  'Excerpt-scoped model intent/probability after complete zero-relationship Lane D. A-D remain immutable; low confidence never overrides importance.';
