-- Give routine handovers their own typed destination while preserving tenant ownership.
-- Existing handed_over rows remain valid through their destination_task_id.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.work_capture
  ADD COLUMN destination_routine_id uuid,
  ADD CONSTRAINT work_capture_destination_routine_tenant_fkey
    FOREIGN KEY (tenant_id, destination_routine_id)
    REFERENCES public.automation (tenant_id, id)
    ON DELETE RESTRICT;

ALTER TABLE public.work_capture DROP CONSTRAINT work_capture_destination_check;
ALTER TABLE public.work_capture ADD CONSTRAINT work_capture_destination_check CHECK (
  (state = 'in_box'
    AND destination_task_id IS NULL AND destination_routine_id IS NULL
    AND destination_note_id IS NULL AND destination_label IS NULL AND disposition_at IS NULL)
  OR
  (state = 'made_todo'
    AND destination_task_id IS NOT NULL AND destination_routine_id IS NULL
    AND destination_note_id IS NULL AND destination_label IS NOT NULL AND disposition_at IS NOT NULL)
  OR
  (state = 'handed_over'
    AND num_nonnulls(destination_task_id, destination_routine_id) = 1
    AND destination_note_id IS NULL AND destination_label IS NOT NULL AND disposition_at IS NOT NULL)
  OR
  (state = 'kept_note'
    AND destination_task_id IS NULL AND destination_routine_id IS NULL
    AND destination_note_id IS NOT NULL AND destination_label IS NOT NULL AND disposition_at IS NOT NULL)
);

GRANT UPDATE (destination_routine_id) ON public.work_capture TO sara_app;
