-- Owner-editable AI cost budget: one audited supersession authority for tenant-scope policy
-- versions. Additive. sara_app gets EXECUTE on one function and no table privilege; the policy
-- table stays append-only except for the one shortening this function performs.
SET LOCAL lock_timeout = '2s';

-- The table is FORCE ROW LEVEL SECURITY with a sara_app SELECT policy only, so its owner sees and
-- writes nothing. The SECURITY DEFINER function below runs as sara_migration_admin and needs
-- standing access to exactly the rows of the tenant in the active request context.
CREATE POLICY ai_budget_policy_version_owner_edit_select_v1 ON public.ai_budget_policy_version
  FOR SELECT TO sara_migration_admin
  USING (scope = 'tenant' AND tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_policy_version_owner_edit_insert_v1 ON public.ai_budget_policy_version
  FOR INSERT TO sara_migration_admin
  WITH CHECK (scope = 'tenant' AND tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_policy_version_owner_edit_update_v1 ON public.ai_budget_policy_version
  FOR UPDATE TO sara_migration_admin
  USING (scope = 'tenant' AND tenant_id = public.app_current_tenant_id())
  WITH CHECK (scope = 'tenant' AND tenant_id = public.app_current_tenant_id());

-- Immutability stays. The single exception: the currently active tenant-scope version may have
-- its end moved forward to "now" (never extended, never moved into the past before this
-- transaction, no other column touched), and only by a sara_migration_admin definer context.
-- DELETE and every other UPDATE are rejected exactly as before.
CREATE OR REPLACE FUNCTION public.reject_ai_budget_policy_version_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  observed_at TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF TG_OP = 'UPDATE'
    AND current_user = 'sara_migration_admin'
    AND OLD.scope = 'tenant'
    AND (to_jsonb(NEW) - 'effective_until') = (to_jsonb(OLD) - 'effective_until')
    AND OLD.effective_from <= observed_at
    AND OLD.effective_until > observed_at
    AND NEW.effective_until < OLD.effective_until
    AND NEW.effective_until > OLD.effective_from
    AND NEW.effective_until >= transaction_timestamp()
    AND NEW.effective_until <= observed_at
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ai_budget_policy_version is immutable'
    USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION public.app_supersede_ai_budget_policy_v1(
  p_period_kind text,
  p_limit_usd numeric,
  p_warning_threshold_bps integer,
  p_mode text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  acting_tenant UUID := public.app_current_tenant_id();
  acting_user UUID := public.app_current_user_id();
  new_limit_micros BIGINT;
  changed_at TIMESTAMPTZ;
  active_policy public.ai_budget_policy_version%ROWTYPE;
  inserted_policy public.ai_budget_policy_version%ROWTYPE;
  next_window_start TIMESTAMPTZ;
  new_effective_until TIMESTAMPTZ;
BEGIN
  -- Same context the row-level policies read; nothing is taken from the arguments.
  IF acting_tenant IS NULL
    OR acting_user IS NULL
    OR (public.app_current_tenant_role() = 'admin' OR public.app_is_platform_admin()) IS NOT TRUE
  THEN
    RAISE EXCEPTION 'AI_BUDGET_EDIT_FORBIDDEN'
      USING ERRCODE = '42501',
        DETAIL = 'Changing the AI cost budget requires an administrator of the active tenant.';
  END IF;

  IF p_period_kind IS NULL OR p_period_kind NOT IN ('day', 'month') THEN
    RAISE EXCEPTION 'AI_BUDGET_PERIOD_INVALID'
      USING ERRCODE = '22023', DETAIL = 'Allowed periods: day, month.';
  END IF;
  IF p_limit_usd IS NULL
    OR p_limit_usd = 'NaN'::NUMERIC
    OR p_limit_usd NOT BETWEEN 0.000001 AND 1000000000
  THEN
    RAISE EXCEPTION 'AI_BUDGET_LIMIT_OUT_OF_RANGE'
      USING ERRCODE = '22023',
        DETAIL = 'Allowed limit: 0.000001 to 1000000000 USD.';
  END IF;
  IF p_limit_usd * 1000000 <> trunc(p_limit_usd * 1000000) THEN
    RAISE EXCEPTION 'AI_BUDGET_LIMIT_PRECISION'
      USING ERRCODE = '22023',
        DETAIL = 'The limit may have at most six decimal places; it is never rounded.';
  END IF;
  IF p_warning_threshold_bps IS NULL OR p_warning_threshold_bps NOT BETWEEN 0 AND 10000 THEN
    RAISE EXCEPTION 'AI_BUDGET_WARNING_THRESHOLD_OUT_OF_RANGE'
      USING ERRCODE = '22023',
        DETAIL = 'Allowed warning threshold: 0 to 10000 basis points (0 to 100 percent).';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('observe', 'warn', 'enforce') THEN
    RAISE EXCEPTION 'AI_BUDGET_MODE_INVALID'
      USING ERRCODE = '22023', DETAIL = 'Allowed modes: observe, warn, enforce.';
  END IF;
  new_limit_micros := (p_limit_usd * 1000000)::BIGINT;

  -- Same lock key as scripts/security/manage-ai-budget-policy.mjs, so the two writers serialize.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('sara-ai-budget-policy:tenant:' || acting_tenant::TEXT, 0)
  );
  changed_at := clock_timestamp();

  SELECT policy.* INTO active_policy
  FROM public.ai_budget_policy_version AS policy
  WHERE policy.scope = 'tenant'
    AND policy.tenant_id = acting_tenant
    AND policy.budget_key = 'ai-cost-total'
    AND policy.currency = 'USD'
    AND policy.period_kind = p_period_kind
    AND policy.period_timezone = 'UTC'
    AND policy.effective_from <= changed_at
    AND policy.effective_until > changed_at
  FOR UPDATE;

  IF FOUND THEN
    IF active_policy.limit_micros = new_limit_micros
      AND active_policy.warning_threshold_bps = p_warning_threshold_bps
      AND active_policy.mode = p_mode
    THEN
      RETURN jsonb_build_object(
        'changed', false,
        'policy_version_id', active_policy.id,
        'superseded_policy_version_id', NULL,
        'period_kind', active_policy.period_kind,
        'limit_micros', active_policy.limit_micros::TEXT,
        'warning_threshold_bps', active_policy.warning_threshold_bps,
        'mode', active_policy.mode,
        'effective_from', active_policy.effective_from,
        'effective_until', active_policy.effective_until,
        'created_by', active_policy.created_by,
        'source_revision', active_policy.source_revision,
        'created_at', active_policy.created_at
      );
    END IF;
    IF active_policy.effective_from >= changed_at THEN
      RAISE EXCEPTION 'AI_BUDGET_EDIT_CONFLICT'
        USING ERRCODE = '40001',
          DETAIL = 'The active budget version started in this same instant; try again.';
    END IF;
    UPDATE public.ai_budget_policy_version
    SET effective_until = changed_at
    WHERE id = active_policy.id;
  END IF;

  -- The new version runs until the next already-recorded window for this budget, or open-ended.
  -- It does not inherit the end date of the version it replaces: a budget the owner set does not
  -- silently stop applying.
  SELECT min(policy.effective_from) INTO next_window_start
  FROM public.ai_budget_policy_version AS policy
  WHERE policy.scope = 'tenant'
    AND policy.tenant_id = acting_tenant
    AND policy.budget_key = 'ai-cost-total'
    AND policy.currency = 'USD'
    AND policy.period_kind = p_period_kind
    AND policy.period_timezone = 'UTC'
    AND policy.effective_from > changed_at;
  new_effective_until := COALESCE(next_window_start, '9999-12-31 00:00:00+00'::TIMESTAMPTZ);

  INSERT INTO public.ai_budget_policy_version (
    scope, tenant_id, budget_key, currency, limit_micros, warning_threshold_bps,
    period_kind, period_timezone, mode, effective_from, effective_until,
    source_revision, created_by
  ) VALUES (
    'tenant', acting_tenant, 'ai-cost-total', 'USD', new_limit_micros, p_warning_threshold_bps,
    p_period_kind, 'UTC', p_mode, changed_at, new_effective_until,
    'owner-edit:' || to_char(changed_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US"Z"'),
    'user:' || acting_user::TEXT
  )
  RETURNING * INTO inserted_policy;

  RETURN jsonb_build_object(
    'changed', true,
    'policy_version_id', inserted_policy.id,
    'superseded_policy_version_id', active_policy.id,
    'period_kind', inserted_policy.period_kind,
    'limit_micros', inserted_policy.limit_micros::TEXT,
    'warning_threshold_bps', inserted_policy.warning_threshold_bps,
    'mode', inserted_policy.mode,
    'effective_from', inserted_policy.effective_from,
    'effective_until', inserted_policy.effective_until,
    'created_by', inserted_policy.created_by,
    'source_revision', inserted_policy.source_revision,
    'created_at', inserted_policy.created_at
  );
END;
$$;

ALTER FUNCTION public.app_supersede_ai_budget_policy_v1(text, numeric, integer, text)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_supersede_ai_budget_policy_v1(text, numeric, integer, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_supersede_ai_budget_policy_v1(text, numeric, integer, text)
  TO sara_app;
COMMENT ON FUNCTION public.app_supersede_ai_budget_policy_v1(text, numeric, integer, text) IS
  'Tenant administrator authority for the AI cost budget: closes the active tenant-scope version now and records its successor in one transaction.';
