-- The chat-note owner policy on atomic_unit gains a fast path for
-- point mode with a closed candidate list: when the list is set, the EXISTS
-- check replaces the IN-enumeration. The policy on atomic_unit_head is
-- unchanged. No table is rewritten. RLS stays the last barrier.
SET search_path = pg_catalog, public, pg_temp;

ALTER POLICY sara_chat_note_owner_select ON public.atomic_unit USING (
  label_key <> 'sara.chat_note' OR
  CASE WHEN (SELECT current_setting('app.knowledge_edge_scope',true))='today'
    OR ((SELECT current_setting('app.atomic_unit_visibility_mode',true))='point'
        AND (SELECT nullif(current_setting('app.knowledge_candidate_ids',true),'')) IS NOT NULL)
    THEN EXISTS (
      SELECT 1 FROM public.object_ref r
      JOIN public.chat_threads t ON t.tenant_id=r.tenant_id AND t.id=r.object_id
      WHERE r.tenant_id=atomic_unit.tenant_id AND r.id=atomic_unit.subject_object_ref_id
        AND t.tenant_id=(SELECT public.app_current_tenant_id())
        AND t.owner_user_id=(SELECT public.app_current_user_id()) AND NOT t.is_archived
        AND r.object_type='chat_thread' AND r.deleted_at IS NULL AND NOT r.no_ai_usage OFFSET 0)
    ELSE (tenant_id,subject_object_ref_id) IN (
      SELECT r.tenant_id,r.id FROM public.object_ref r
      JOIN public.chat_threads t ON t.tenant_id=r.tenant_id AND t.id=r.object_id
      WHERE t.tenant_id=(SELECT public.app_current_tenant_id())
        AND t.owner_user_id=(SELECT public.app_current_user_id()) AND NOT t.is_archived
        AND r.object_type='chat_thread' AND r.deleted_at IS NULL AND NOT r.no_ai_usage)
  END);
