-- A parent can document a remembered provider outage from another call.
-- Only inherit its budget when it belongs to this request or this run.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $migration$
DECLARE
  target constant regprocedure :=
    'public.app_reserve_ai_budget_observe_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz)'::regprocedure;
  original text;
  parent_match constant text := 'AND reservation.attempt_id = selected_attempt.parent_attempt_id';
BEGIN
  -- Keep the existing definer, grants, provenance checks and reservation logic.
  SELECT pg_get_functiondef(oid) INTO STRICT original
    FROM pg_proc WHERE oid = target AND proowner = current_user::regrole AND prosecdef;
  IF strpos(original, parent_match) = 0 THEN
    RAISE EXCEPTION 'Missing parent budget lookup in %', target;
  END IF;
  EXECUTE replace(original, parent_match, parent_match || $scope$
        AND EXISTS (
          SELECT 1 FROM public.ai_provider_attempt AS parent
          WHERE parent.tenant_id = p_tenant_id AND parent.id = selected_attempt.parent_attempt_id
            AND (parent.logical_request_id = selected_attempt.logical_request_id
              OR parent.run_id = selected_attempt.run_id)
        )$scope$);
END
$migration$;
