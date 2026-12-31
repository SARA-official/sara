-- The closed candidate list may narrow the visible parent set; RLS of
-- atomic_unit stays the last barrier and the plain form is unchanged without a list.
-- No table is rewritten. GRANT, REVOKE and OWNER of the function stay as they are.
SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_parent_set_v1() RETURNS TABLE(unit_id uuid) LANGUAGE plpgsql STABLE SECURITY INVOKER ROWS 1000 SET search_path = pg_catalog, public, pg_temp AS $s$ DECLARE keys uuid[] := nullif(current_setting('app.knowledge_candidate_ids', true), '')::uuid[]; BEGIN IF keys IS NULL THEN RETURN QUERY SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id = (SELECT public.app_current_tenant_id()); ELSE RETURN QUERY SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id = (SELECT public.app_current_tenant_id()) AND u.id = ANY(keys); END IF; END $s$;
