
DO $logging_partition_tenant_rls_postcondition$
DECLARE
  bare_child TEXT;
  creator_def TEXT;
  creator_security_definer BOOLEAN;
BEGIN
  SELECT string_agg(bare.relname, ', ' ORDER BY bare.relname)
  INTO bare_child
  FROM pg_catalog.pg_class AS bare
  JOIN pg_catalog.pg_namespace AS bare_namespace
    ON bare_namespace.oid = bare.relnamespace
  JOIN pg_catalog.pg_inherits AS inheritance
    ON inheritance.inhrelid = bare.oid
  JOIN pg_catalog.pg_class AS parent_relation
    ON parent_relation.oid = inheritance.inhparent
  WHERE bare_namespace.nspname = 'public'
    AND bare.relkind = 'r'
    AND parent_relation.relname IN (
      'audit_activity',
      'audit_revisions',
      'interaction_debug',
      'interaction_event'
    )
    AND bare.relname ~ ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    AND (
      NOT bare.relrowsecurity
      OR NOT bare.relforcerowsecurity
      -- The reviewed contract is forced RLS plus the exact tenant policy. Early
      -- bootstrap months additionally carry a legacy tenant_rls policy that the
      -- recorded heads pin; the repair must not drop pinned history, so extra
      -- policies are not a violation here (the inventory digest pins them).
      OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policy AS policy_record
        WHERE policy_record.polrelid = bare.oid
          AND policy_record.polname = 'sara_app_tenant_isolation'
          AND policy_record.polcmd = '*'
          AND policy_record.polpermissive
          AND policy_record.polroles = ARRAY[
            (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
             WHERE role_record.rolname = 'sara_app')
          ]::oid[]
          AND pg_catalog.pg_get_expr(
            policy_record.polqual,
            policy_record.polrelid,
            TRUE
          ) = 'app_can_access_tenant(tenant_id)'
          AND pg_catalog.pg_get_expr(
            policy_record.polwithcheck,
            policy_record.polrelid,
            TRUE
          ) = 'app_can_access_tenant(tenant_id)'
      )
    );

  IF bare_child IS NOT NULL THEN
    RAISE EXCEPTION 'log partition children without the exact reviewed tenant RLS shape: %', bare_child;
  END IF;

  SELECT
    pg_catalog.pg_get_functiondef(creator.oid),
    creator.prosecdef
  INTO creator_def, creator_security_definer
  FROM pg_catalog.pg_proc AS creator
  JOIN pg_catalog.pg_namespace AS creator_namespace
    ON creator_namespace.oid = creator.pronamespace
  WHERE creator_namespace.nspname = 'public'
    AND creator.proname = 'create_monthly_partition';

  IF creator_def IS NULL THEN
    RAISE EXCEPTION 'public.create_monthly_partition is missing';
  END IF;
  IF NOT creator_security_definer THEN
    RAISE EXCEPTION 'public.create_monthly_partition is not SECURITY DEFINER';
  END IF;
  -- Match the actual guard syntax, not prose: the creator body legitimately
  -- documents the historical defect in a comment.
  IF creator_def LIKE '%IF target_table = ''interaction_event'' THEN%' THEN
    RAISE EXCEPTION 'create_monthly_partition still guards tenant shaping to interaction_event only';
  END IF;
  IF creator_def NOT LIKE '%ENABLE ROW LEVEL SECURITY%'
    OR creator_def NOT LIKE '%FORCE ROW LEVEL SECURITY%'
    OR creator_def NOT LIKE '%sara_app_tenant_isolation%' THEN
    RAISE EXCEPTION 'create_monthly_partition does not emit the reviewed tenant RLS shape';
  END IF;
END
$logging_partition_tenant_rls_postcondition$;

