-- Forward-only queue outbox. A WorkPlanner run is durable before Redis enqueue,
-- and a failed producer call leaves a recoverable intent.
CREATE TABLE public.workplanner_queue_intent (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  intent_key TEXT NOT NULL,
  queue_name TEXT NOT NULL,
  user_id UUID,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_dependency',
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT workplanner_queue_intent_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.workplanner_run (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT workplanner_queue_intent_identity_unique
    UNIQUE (tenant_id, run_id, intent_key),
  CONSTRAINT workplanner_queue_intent_shape_check CHECK (
    char_length(intent_key) BETWEEN 1 AND 128
    AND intent_key ~ '^[a-zA-Z0-9._:/-]+$'
    AND char_length(queue_name) BETWEEN 1 AND 256
    AND queue_name ~ '^[a-zA-Z0-9._:/-]+$'
    AND trigger IN ('start', 'recover')
    AND status IN ('pending_dependency', 'pending', 'delivered')
    AND delivery_attempts BETWEEN 0 AND 1000000
    AND (
      last_error_code IS NULL
      OR (
        char_length(last_error_code) BETWEEN 1 AND 128
        AND last_error_code ~ '^[A-Z0-9_:-]+$'
      )
    )
  )
);

ALTER TABLE public.workplanner_queue_intent OWNER TO sara_migration_admin;

CREATE INDEX idx_workplanner_queue_intent_recovery
  ON public.workplanner_queue_intent (queue_name, status, delivery_attempts, id)
  WHERE status IN ('pending_dependency', 'pending');

ALTER TABLE public.workplanner_queue_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workplanner_queue_intent FORCE ROW LEVEL SECURITY;

CREATE POLICY workplanner_queue_intent_tenant_isolation
  ON public.workplanner_queue_intent
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

REVOKE ALL ON TABLE public.workplanner_queue_intent FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.workplanner_queue_intent TO sara_app;
GRANT USAGE, SELECT ON SEQUENCE public.workplanner_queue_intent_id_seq TO sara_app;
