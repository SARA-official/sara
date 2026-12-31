-- Keep the existing legal edges verbatim and reserve both new edges for corrections.
ALTER TABLE public.atomic_unit_transition ADD COLUMN correction_json jsonb;
DO $$
DECLARE old_edges text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT old_edges FROM pg_constraint
    WHERE conrelid='public.atomic_unit_transition'::regclass
      AND conname='atomic_unit_transition_legal_state_check';
  ALTER TABLE public.atomic_unit_transition DROP CONSTRAINT atomic_unit_transition_legal_state_check;
  EXECUTE format($ddl$
    ALTER TABLE public.atomic_unit_transition ADD CONSTRAINT atomic_unit_transition_legal_state_check CHECK (
      CASE WHEN transition_type='booking_correction' THEN
        previous_state IS NOT DISTINCT FROM 'invalidated' AND next_state IN ('superseded','expired')
        AND (next_state='superseded') = (superseding_unit_id IS NOT NULL)
        AND affected_head_key IS NULL AND actor_object_ref_id IS NOT NULL
        AND coalesce(btrim(reason_text),'') <> '' AND correction_json IS NOT NULL
        AND coalesce(correction_json->>'corrected_sequence','') ~ '^[1-9][0-9]*$'
        AND coalesce(correction_json->>'source_event','') ~ '^evt_[0-9a-f]{20,32}$'
      ELSE correction_json IS NULL AND (%s) END)
  $ddl$,old_edges);
END $$;

-- A clarification does not touch the immutable original transition or create a lifecycle event.
CREATE TABLE public.atomic_unit_supersession_note (
  tenant_id uuid NOT NULL, workspace_key uuid NOT NULL, unit_id uuid NOT NULL,
  corrected_sequence bigint NOT NULL CHECK (corrected_sequence > 0),
  decision_unit_id uuid NOT NULL, source_event text NOT NULL CHECK (source_event ~ '^evt_[0-9a-f]{20,32}$'),
  reason_text text NOT NULL CHECK (btrim(reason_text) <> ''), actor_type text NOT NULL,
  actor_object_ref_id uuid NOT NULL, effective_at timestamptz NOT NULL, transaction_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workspace_key, unit_id, corrected_sequence),
  FOREIGN KEY (tenant_id,workspace_key,unit_id) REFERENCES public.atomic_unit(tenant_id,workspace_key,id),
  FOREIGN KEY (tenant_id,workspace_key,decision_unit_id) REFERENCES public.atomic_unit(tenant_id,workspace_key,id),
  FOREIGN KEY (tenant_id,actor_object_ref_id) REFERENCES public.object_ref(tenant_id,id)
);
ALTER TABLE public.atomic_unit_supersession_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_supersession_note FORCE ROW LEVEL SECURITY;
CREATE POLICY visible_notes ON public.atomic_unit_supersession_note FOR ALL TO sara_app USING (
  public.atomic_unit_visible_v1(tenant_id,workspace_key,unit_id) AND
  public.atomic_unit_visible_v1(tenant_id,workspace_key,decision_unit_id)
);
GRANT SELECT, INSERT ON public.atomic_unit_supersession_note TO sara_app;
