SET LOCAL lock_timeout = '2s';

CREATE TABLE public.chat_user_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  tool_call_id text NOT NULL,
  effect_kind text NOT NULL CHECK (effect_kind IN ('routine_delete')),
  effects jsonb NOT NULL CHECK (jsonb_typeof(effects) = 'array' AND jsonb_array_length(effects) > 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'declined', 'withdrawn')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  result jsonb,
  context_turn_id uuid,
  tool_replays jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(tool_replays) = 'object'),
  FOREIGN KEY (tenant_id, turn_id) REFERENCES public.chat_turn (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, context_turn_id) REFERENCES public.chat_turn (tenant_id, id) ON DELETE SET NULL (context_turn_id),
  CHECK (
    (state = 'pending' AND decided_by IS NULL AND decided_at IS NULL AND result IS NULL AND context_turn_id IS NULL)
    OR (state IN ('accepted', 'declined') AND decided_by IS NOT NULL AND decided_by = user_id
      AND decided_at IS NOT NULL AND result IS NOT NULL)
    OR (state = 'withdrawn' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND result IS NOT NULL)
  ),
  UNIQUE (tenant_id, user_id, thread_id, turn_id, tool_call_id)
);

CREATE INDEX chat_user_approval_source_turn_idx
  ON public.chat_user_approval (tenant_id, turn_id);
CREATE INDEX chat_user_approval_open_owner_idx
  ON public.chat_user_approval (tenant_id, user_id, effect_kind)
  WHERE state = 'pending';
CREATE INDEX chat_user_approval_pending_receipt_idx
  ON public.chat_user_approval (tenant_id, user_id, thread_id, decided_at, id)
  WHERE state IN ('accepted', 'declined', 'withdrawn') AND context_turn_id IS NULL;

ALTER TABLE public.chat_user_approval OWNER TO sara_migration_admin;
ALTER TABLE public.chat_user_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_user_approval FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.chat_user_approval FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT ON public.chat_user_approval TO sara_app;
GRANT UPDATE (state, decided_by, decided_at, result, context_turn_id, tool_replays) ON public.chat_user_approval TO sara_app;

CREATE POLICY chat_user_approval_owner ON public.chat_user_approval TO sara_app
  USING (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id());
