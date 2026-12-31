-- Owner-private text captured before the user chooses an existing Task or Note destination.
-- This table stores the raw source and its eventual receipt; it is not a second Task/Note store.
-- Disposition immutability is enforced by the canonical service after completion.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.work_capture (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  client_request_id uuid NOT NULL,
  raw_text text NOT NULL,
  state text NOT NULL DEFAULT 'in_box',
  destination_task_id uuid,
  destination_note_id uuid,
  destination_label text,
  disposition_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid,
  purge_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_capture_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT work_capture_raw_text_check
    CHECK (length(btrim(raw_text)) > 0 AND octet_length(raw_text) <= 10485760),
  CONSTRAINT work_capture_state_check
    CHECK (state IN ('in_box', 'made_todo', 'kept_note')),
  CONSTRAINT work_capture_destination_check
    CHECK (
      (state = 'in_box'
        AND destination_task_id IS NULL
        AND destination_note_id IS NULL
        AND destination_label IS NULL
        AND disposition_at IS NULL)
      OR
      (state = 'made_todo'
        AND destination_task_id IS NOT NULL
        AND destination_note_id IS NULL
        AND destination_label IS NOT NULL
        AND disposition_at IS NOT NULL)
      OR
      (state = 'kept_note'
        AND destination_task_id IS NULL
        AND destination_note_id IS NOT NULL
        AND destination_label IS NOT NULL
        AND disposition_at IS NOT NULL)
    ),
  CONSTRAINT work_capture_tombstone_check
    CHECK (
      (deleted_at IS NULL AND deleted_by IS NULL AND purge_at IS NULL)
      OR
      (deleted_at IS NOT NULL
        AND state = 'in_box'
        AND purge_at IS NOT NULL
        AND purge_at = deleted_at + interval '30 days')
    ),
  CONSTRAINT work_capture_owner_request_unique
    UNIQUE (tenant_id, owner_user_id, client_request_id)
);

CREATE INDEX work_capture_owner_active_page_idx
  ON public.work_capture (tenant_id, owner_user_id, state, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX work_capture_owner_trash_page_idx
  ON public.work_capture (tenant_id, owner_user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NOT NULL AND state = 'in_box';

ALTER TABLE public.work_capture OWNER TO sara_migration_admin;
ALTER TABLE public.work_capture ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.work_capture FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.work_capture
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT SELECT ON TABLE public.work_capture TO sara_app;
GRANT INSERT (tenant_id, owner_user_id, client_request_id, raw_text, state)
  ON TABLE public.work_capture TO sara_app;
GRANT UPDATE (
  state,
  destination_task_id,
  destination_note_id,
  destination_label,
  disposition_at,
  deleted_at,
  deleted_by,
  purge_at,
  updated_at
)
  ON TABLE public.work_capture TO sara_app;

CREATE POLICY work_capture_owner_select_v1
  ON public.work_capture
  FOR SELECT TO sara_app
  USING (
    tenant_id = public.app_current_tenant_id()
    AND owner_user_id = public.app_current_user_id()
  );
CREATE POLICY work_capture_owner_insert_v1
  ON public.work_capture
  FOR INSERT TO sara_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND owner_user_id = public.app_current_user_id()
  );
CREATE POLICY work_capture_owner_update_v1
  ON public.work_capture
  FOR UPDATE TO sara_app
  USING (
    tenant_id = public.app_current_tenant_id()
    AND owner_user_id = public.app_current_user_id()
  )
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND owner_user_id = public.app_current_user_id()
  );

COMMENT ON TABLE public.work_capture IS
  'Owner-private raw text and disposition receipt; the canonical service enforces receipt immutability after completion. Destination IDs are snapshots without target foreign keys.';
COMMENT ON COLUMN public.work_capture.purge_at IS
  'Thirty-day retention boundary for an in-box soft trash; no purge worker is part of this migration.';
