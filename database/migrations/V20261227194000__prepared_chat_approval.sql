-- An internal task keeps native owner Chat provenance separate from mandatory System C run IDs.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.prepared_chat_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  withdrawn_at timestamptz,
  CHECK (withdrawn_at IS NULL OR selected_ids IS NULL),
  entry_ref text NOT NULL,
  entry_revision text NOT NULL,
  source_key text NOT NULL,
  revision text NOT NULL,
  effects jsonb NOT NULL CHECK (jsonb_typeof(effects) = 'array' AND jsonb_array_length(effects) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  selected_ids text[],
  decided_at timestamptz,
  results jsonb,
  context_turn_id uuid,
  UNIQUE (tenant_id, user_id, source_key),
  UNIQUE (tenant_id, user_id, thread_id, turn_id, entry_ref),
  FOREIGN KEY (tenant_id, turn_id) REFERENCES public.chat_turn(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, context_turn_id) REFERENCES public.chat_turn(tenant_id, id) ON DELETE SET NULL (context_turn_id),
  CHECK ((selected_ids IS NULL AND decided_at IS NULL AND results IS NULL AND context_turn_id IS NULL)
    OR (selected_ids IS NOT NULL AND decided_at IS NOT NULL AND results IS NOT NULL
      AND jsonb_typeof(results) = 'array' AND jsonb_array_length(results) = jsonb_array_length(effects)))
);

ALTER TABLE public.prepared_chat_approval OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_chat_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_chat_approval FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.prepared_chat_approval FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.prepared_chat_approval TO sara_app;
GRANT INSERT (tenant_id, user_id, thread_id, turn_id, run_id, entry_ref, entry_revision, source_key, revision, effects)
  ON public.prepared_chat_approval TO sara_app;
GRANT UPDATE (selected_ids, decided_at, results, context_turn_id, withdrawn_at) ON public.prepared_chat_approval TO sara_app;
CREATE POLICY prepared_chat_approval_owner ON public.prepared_chat_approval TO sara_app
  USING (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND user_id = public.app_current_user_id()
    AND EXISTS (SELECT FROM public.chat_turn t JOIN public.chat_threads h ON h.id=t.thread_id AND h.tenant_id=t.tenant_id
      WHERE t.tenant_id=prepared_chat_approval.tenant_id AND t.id=prepared_chat_approval.turn_id
        AND h.id=prepared_chat_approval.thread_id AND t.requested_by_user_id=prepared_chat_approval.user_id
        AND h.owner_user_id=prepared_chat_approval.user_id AND h.visibility='private'));
