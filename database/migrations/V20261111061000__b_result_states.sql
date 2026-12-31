-- 10.84 B4a: code-owned result states and their observed transition times.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.b_result
  ADD COLUMN classified_at timestamptz,
  ADD COLUMN displayed_at timestamptz,
  ADD COLUMN handed_to_a_at timestamptz,
  ADD COLUMN completed_at timestamptz,
  DROP CONSTRAINT b_result_state_check,
  ADD CONSTRAINT b_result_state_check CHECK (state IN ('neu','eingeordnet','angezeigt','an_A_uebergeben','erledigt')),
  ADD CONSTRAINT b_result_state_times_check CHECK (
    (classified_at IS NOT NULL) = (state IN ('eingeordnet','angezeigt','an_A_uebergeben','erledigt'))
    AND (displayed_at IS NOT NULL) = (state IN ('angezeigt','an_A_uebergeben','erledigt'))
    AND (handed_to_a_at IS NOT NULL) = (state IN ('an_A_uebergeben','erledigt'))
    AND (completed_at IS NOT NULL) = (state='erledigt')
    AND (classified_at IS NULL OR classified_at>=created_at)
    AND (displayed_at IS NULL OR displayed_at>=classified_at)
    AND (handed_to_a_at IS NULL OR handed_to_a_at>=displayed_at)
    AND (completed_at IS NULL OR completed_at>=handed_to_a_at)
  );
CREATE POLICY b_result_owner_update ON public.b_result FOR UPDATE TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
GRANT UPDATE(state,classified_at,displayed_at,handed_to_a_at,completed_at) ON public.b_result TO sara_app;
