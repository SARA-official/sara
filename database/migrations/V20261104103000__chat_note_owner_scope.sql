-- 1.64: a SARA session notebook is visible only to the chat owner, even for a shared chat.
-- Additive restriction for the NEW label only. Existing labels/policies remain unchanged.
-- This closes the existing tenant-wide AU read path before this label can be written.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE POLICY sara_chat_note_owner_select ON public.atomic_unit
  AS RESTRICTIVE FOR SELECT TO sara_app
  USING (label_key <> 'sara.chat_note' OR EXISTS (
    SELECT 1 FROM public.object_ref subject
    JOIN public.chat_threads thread
      ON thread.tenant_id = subject.tenant_id AND thread.id = subject.object_id
    WHERE subject.tenant_id = atomic_unit.tenant_id AND subject.id = atomic_unit.subject_object_ref_id
      AND subject.object_type = 'chat_thread' AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage
      AND thread.tenant_id = public.app_current_tenant_id()
      AND thread.owner_user_id = public.app_current_user_id() AND NOT thread.is_archived
  ));

CREATE POLICY sara_chat_note_owner_select ON public.atomic_unit_candidate
  AS RESTRICTIVE FOR SELECT TO sara_app
  USING (label_key <> 'sara.chat_note' OR EXISTS (
    SELECT 1 FROM public.object_ref subject
    JOIN public.chat_threads thread
      ON thread.tenant_id = subject.tenant_id AND thread.id = subject.object_id
    WHERE subject.tenant_id = atomic_unit_candidate.tenant_id AND subject.id = atomic_unit_candidate.subject_object_ref_id
      AND subject.object_type = 'chat_thread' AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage
      AND thread.tenant_id = public.app_current_tenant_id()
      AND thread.owner_user_id = public.app_current_user_id() AND NOT thread.is_archived
  ));

CREATE POLICY sara_chat_note_owner_select ON public.atomic_unit_head
  AS RESTRICTIVE FOR SELECT TO sara_app
  USING (label_key <> 'sara.chat_note' OR EXISTS (
    SELECT 1 FROM public.object_ref subject
    JOIN public.chat_threads thread
      ON thread.tenant_id = subject.tenant_id AND thread.id = subject.object_id
    WHERE subject.tenant_id = atomic_unit_head.tenant_id AND subject.id = atomic_unit_head.subject_object_ref_id
      AND subject.object_type = 'chat_thread' AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage
      AND thread.tenant_id = public.app_current_tenant_id()
      AND thread.owner_user_id = public.app_current_user_id() AND NOT thread.is_archived
  ));
