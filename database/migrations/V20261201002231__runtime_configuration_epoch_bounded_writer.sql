-- Bound new writer rows to 256 slots per scope. The sum still includes the base and legacy PID rows.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_advance_v1(p_tenant_id uuid, p_scope text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE counter_key text; guard_name text;
BEGIN
  IF pg_catalog.pg_trigger_depth() = 0 OR p_scope NOT IN ('config', 'user') THEN
    RAISE EXCEPTION 'Runtime configuration epochs require a registered source trigger'
      USING ERRCODE = '42501';
  END IF;
  counter_key := p_scope || ':' || coalesce(p_tenant_id::text, 'global');
  guard_name := 'sara_runtime_epoch.' || p_scope || '_' ||
    coalesce(pg_catalog.replace(p_tenant_id::text, '-', ''), 'global');
  -- SET LOCAL rolls back with a savepoint, as does its counter increment. Multiple source
  -- writes in one transaction need one committed invalidation, not one hot-row update each.
  IF pg_catalog.current_setting(guard_name, true) = '1' THEN RETURN; END IF;
  BEGIN
    INSERT INTO public.runtime_configuration_epoch AS current_epoch
      (scope_key, backend_pid, tenant_id, scope, epoch)
      VALUES (counter_key, 2000000000 + (pg_catalog.pg_backend_pid() % 256), p_tenant_id, p_scope, 1)
      ON CONFLICT (scope_key, backend_pid) DO UPDATE
      SET epoch = current_epoch.epoch + 1, updated_at = transaction_timestamp();
  EXCEPTION WHEN foreign_key_violation THEN
    -- A tenant deleted in this transaction has no remaining process entry to authorize.
    RETURN;
  END;
  PERFORM pg_catalog.set_config(guard_name, '1', true);
  PERFORM pg_catalog.pg_notify('sara_runtime_configuration_changed',
    pg_catalog.json_build_object('tenant_id', p_tenant_id, 'scope', p_scope)::text);
END;
$function$;
