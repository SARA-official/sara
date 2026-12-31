-- Extend the memory schema without rewriting existing rows.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.chat_delegate_session (
  session_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.chat_delegate_session OWNER TO sara_migration_admin;
ALTER TABLE public.chat_delegate_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_delegate_session FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_delegate_session_select ON public.chat_delegate_session
  FOR SELECT TO sara_app USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY chat_delegate_session_insert ON public.chat_delegate_session
  FOR INSERT TO sara_app WITH CHECK (tenant_id = public.app_current_tenant_id());

REVOKE ALL ON TABLE public.chat_delegate_session
  FROM PUBLIC, anon, authenticated, postgres, supabase_admin, service_role, sara_app;
GRANT SELECT, INSERT ON TABLE public.chat_delegate_session TO sara_app;

ALTER TABLE public.atomic_unit_assessment
  DROP CONSTRAINT atomic_unit_assessment_authority_class_check,
  ADD CONSTRAINT atomic_unit_assessment_authority_class_check CHECK (
    resolved_authority_class IN (
      'canonical_source', 'coreengine_result', 'user_explicit', 'user_confirmed',
      'user_attributed', 'provider_structured', 'tenant_internal_structured',
      'source_explicit', 'corroborated_observation', 'model_inferred',
      'heuristic_signal', 'legacy_compatibility'
    )
  );

ALTER TABLE public.chat_threads
  ADD COLUMN category text,
  ADD COLUMN external_key text,
  ADD CONSTRAINT chat_threads_category_check CHECK (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  DROP CONSTRAINT chat_threads_context_type_check,
  ADD CONSTRAINT chat_threads_context_type_check CHECK (
    context_type IN ('none', 'inbox', 'task', 'person', 'project', 'company', 'initiative')
  );

CREATE UNIQUE INDEX chat_threads_tenant_category_external_key_uidx
  ON public.chat_threads (tenant_id, category, external_key);
