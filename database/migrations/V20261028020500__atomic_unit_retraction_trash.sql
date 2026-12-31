SET LOCAL lock_timeout = '2s';

-- Mutable deletion projection only: assertions, evidence and semantic history remain append-only.
-- No inline purge: retain the complete unit until the shared purge job supports this object.
CREATE TABLE public.atomic_unit_trash (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  unit_id uuid NOT NULL,
  deleted_at timestamptz,
  deleted_by uuid,
  purge_at timestamptz,
  operation_id uuid NOT NULL,
  heads_json jsonb NOT NULL,
  lifecycle_changed boolean NOT NULL,
  PRIMARY KEY (tenant_id, workspace_key, unit_id),
  FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit (tenant_id, workspace_key, id),
  CHECK (jsonb_typeof(heads_json) = 'array'),
  CHECK ((deleted_at IS NULL AND deleted_by IS NULL AND purge_at IS NULL)
    OR (deleted_at IS NOT NULL AND deleted_by IS NOT NULL AND purge_at = deleted_at + interval '30 days'))
);
CREATE INDEX atomic_unit_trash_due_idx ON public.atomic_unit_trash (tenant_id, purge_at)
  WHERE deleted_at IS NOT NULL;
ALTER TABLE public.atomic_unit_trash ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_trash FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_trash TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.atomic_unit_trash FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.atomic_unit_trash TO sara_app, service_role;

-- Preserve every existing precondition; add only fenced headless retract and the already-defined
-- reinstate operation. The semantic adapter also CAS-checks lifecycle and every saved head.
DO $migration$
DECLARE old_check text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT old_check FROM pg_constraint
    WHERE conrelid='public.atomic_unit_governed_action'::regclass
      AND conname='atomic_unit_governed_action_action_check';
  ALTER TABLE public.atomic_unit_governed_action DROP CONSTRAINT atomic_unit_governed_action_action_check;
  EXECUTE 'ALTER TABLE public.atomic_unit_governed_action ADD CONSTRAINT atomic_unit_governed_action_action_check CHECK (('
    || old_check || ') OR action = ''reinstate'')';

  SELECT pg_get_expr(conbin, conrelid) INTO STRICT old_check FROM pg_constraint
    WHERE conrelid='public.atomic_unit_governed_action'::regclass
      AND conname='atomic_unit_governed_action_precondition_check';
  ALTER TABLE public.atomic_unit_governed_action DROP CONSTRAINT atomic_unit_governed_action_precondition_check;
  EXECUTE 'ALTER TABLE public.atomic_unit_governed_action ADD CONSTRAINT atomic_unit_governed_action_precondition_check CHECK (('
    || old_check || ') OR (action IN (''retract'',''reinstate'') AND target_kind=''unit''
      AND expected_policy_revision IS NOT NULL AND jsonb_typeof(expected_head_versions)=''object''
      AND ((expected_revision IS NOT NULL AND expected_revision > 0)
        OR (action=''reinstate'' AND expected_head_versions<>''{}''::jsonb))))';

  SELECT pg_get_expr(conbin, conrelid) INTO STRICT old_check FROM pg_constraint
    WHERE conrelid='public.atomic_unit_transition'::regclass
      AND conname='atomic_unit_transition_legal_state_check';
  ALTER TABLE public.atomic_unit_transition DROP CONSTRAINT atomic_unit_transition_legal_state_check;
  EXECUTE 'ALTER TABLE public.atomic_unit_transition ADD CONSTRAINT atomic_unit_transition_legal_state_check CHECK (('
    || old_check || ') OR (previous_state=''invalidated'' AND next_state=''active''
      AND affected_head_key IS NULL AND transition_type=''user_reinstate''))';
END $migration$;
