SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.b_result_evidence') IS NOT NULL THEN
    ALTER POLICY b_result_evidence_owner_insert ON public.b_result_evidence
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM b_result_statement statement
      WHERE ((statement.id = b_result_evidence.statement_id) AND (statement.result_id = b_result_evidence.result_id) AND (statement.tenant_id = b_result_evidence.tenant_id) AND (statement.user_id = b_result_evidence.user_id))))));

    ALTER POLICY b_result_evidence_owner_read ON public.b_result_evidence
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.b_result_statement') IS NOT NULL THEN
    ALTER POLICY b_result_statement_owner_insert ON public.b_result_statement
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM b_result result
      WHERE ((result.id = b_result_statement.result_id) AND (result.tenant_id = b_result_statement.tenant_id) AND (result.user_id = b_result_statement.user_id))))));

    ALTER POLICY b_result_statement_owner_read ON public.b_result_statement
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.b_result_statement_check') IS NOT NULL THEN
    ALTER POLICY b_result_statement_check_owner_insert ON public.b_result_statement_check
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM b_result_statement statement
      WHERE ((statement.id = b_result_statement_check.statement_id) AND (statement.result_id = b_result_statement_check.result_id) AND (statement.tenant_id = b_result_statement_check.tenant_id) AND (statement.user_id = b_result_statement_check.user_id))))));

    ALTER POLICY b_result_statement_check_owner_read ON public.b_result_statement_check
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.b_result_subject') IS NOT NULL THEN
    ALTER POLICY b_result_subject_owner_insert ON public.b_result_subject
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM b_result result
      WHERE ((result.id = b_result_subject.result_id) AND (result.tenant_id = b_result_subject.tenant_id) AND (result.user_id = b_result_subject.user_id))))));

    ALTER POLICY b_result_subject_owner_read ON public.b_result_subject
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.board_membership
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_field_value
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_field_value_option
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_origin
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY board_query_epoch_owner_insert_v1 ON public.board_query_epoch
  WITH CHECK (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

ALTER POLICY board_query_epoch_owner_select_v1 ON public.board_query_epoch
  USING (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

ALTER POLICY board_query_epoch_owner_update_v1 ON public.board_query_epoch
  USING (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
  WITH CHECK (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

ALTER POLICY board_query_epoch_tenant_select_v1 ON public.board_query_epoch
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.board_query_epoch_writer_counter') IS NOT NULL THEN
    ALTER POLICY board_query_epoch_writer_owner_v1 ON public.board_query_epoch_writer_counter
      USING (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((pg_trigger_depth() > 0) OR (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

    ALTER POLICY board_query_epoch_writer_tenant_select_v1 ON public.board_query_epoch_writer_counter
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;
