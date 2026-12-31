-- Separate acceptance/lane usage from the unchanged owner budget, in the existing ledger.
-- No historical cost/reservation is relabelled. New tagged attempts select ai-cost-test.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

DO $owner_guard$
BEGIN
  IF (SELECT pg_get_userbyid(proowner) FROM pg_proc
      WHERE oid = 'public.app_reserve_ai_budget_observe_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz)'::regprocedure)
      IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Budget reservation v2 must remain owned by sara_migration_admin';
  END IF;
END;
$owner_guard$;

-- The existing scoped definer already has table SELECT; FORCE RLS needs these tenant-only reads.
CREATE POLICY agent_session_run_test_budget_provenance ON public.agent_session_run
  FOR SELECT TO sara_migration_admin USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY chat_turn_test_budget_provenance ON public.chat_turn
  FOR SELECT TO sara_migration_admin USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY pending_event_test_budget_provenance ON public.agent_session_pending_event
  FOR SELECT TO sara_migration_admin USING (tenant_id = public.app_current_tenant_id());

-- A platform default resolves independently inside every tenant. A tenant override is editable
-- through the existing audited supersession pattern. The owner's ai-cost-total rows are untouched.
ALTER TABLE public.ai_budget_policy_version NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.ai_budget_policy_version (
  id, scope, tenant_id, budget_key, currency, limit_micros, warning_threshold_bps,
  period_kind, period_timezone, mode, effective_from, effective_until, source_revision, created_by
)
SELECT gen_random_uuid(), 'platform', NULL, 'ai-cost-test', 'USD', 15000000, 8000,
  'day', 'UTC', 'enforce', now(), '9999-12-31 00:00:00+00'::timestamptz,
  'separate-test-budget-v1', 'migration:separate-test-budget-v1'
WHERE NOT EXISTS (
  SELECT 1 FROM public.ai_budget_policy_version
  WHERE scope = 'platform' AND budget_key = 'ai-cost-test' AND currency = 'USD'
    AND period_kind = 'day' AND period_timezone = 'UTC'
    AND effective_from <= now() AND now() < effective_until
);
ALTER TABLE public.ai_budget_policy_version FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.app_reserve_ai_budget_observe_v2(p_tenant_id uuid, p_attempt_id uuid, p_idempotency_key text, p_estimate_sku text, p_estimate_unit text, p_estimate_quantity bigint, p_estimate_complete boolean, p_reserved_at timestamp with time zone)
 RETURNS TABLE(reservation_id uuid, policy_version_id uuid, budget_key text, currency text, policy_mode text, period_start timestamp with time zone, period_end timestamp with time zone, estimate_amount_micros bigint, estimate_quality text, limit_micros bigint, current_known_liability_micros numeric, current_unknown_liability_count bigint, utilization_bps numeric, warning boolean, would_block boolean, decision_quality text, duplicate boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  selected_attempt public.ai_provider_attempt%ROWTYPE;
  selected_policy public.ai_budget_policy_version%ROWTYPE;
  selected_price public.ai_pricing_version%ROWTYPE;
  existing_reservation public.ai_budget_reservation%ROWTYPE;
  calculated_amount NUMERIC;
  calculated_estimate BIGINT;
  calculated_quality TEXT;
  calculated_period_start TIMESTAMPTZ;
  calculated_period_end TIMESTAMPTZ;
  known_total NUMERIC;
  unknown_total BIGINT;
  attempt_has_outcome BOOLEAN;
  selected_budget_key TEXT;
  attempt_run_uuid UUID;
  attempt_trace_uuid UUID;
BEGIN
  IF p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'active tenant context does not authorize budget reservation'
      USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL
    OR char_length(p_idempotency_key) NOT BETWEEN 1 AND 200
    OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$'
    OR p_estimate_sku IS NULL
    OR char_length(p_estimate_sku) NOT BETWEEN 1 AND 100
    OR p_estimate_sku !~ '^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$'
    OR p_estimate_unit IS NULL
    OR char_length(p_estimate_unit) NOT BETWEEN 1 AND 100
    OR p_estimate_unit !~ '^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$'
    OR p_estimate_quantity < 0
    OR p_estimate_complete IS NULL
    OR p_reserved_at IS NULL
    OR NOT isfinite(p_reserved_at)
  THEN
    RAISE EXCEPTION 'invalid content-free budget reservation input' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO selected_attempt
  FROM public.ai_provider_attempt
  WHERE tenant_id = p_tenant_id AND id = p_attempt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'durable provider attempt is required before reservation'
      USING ERRCODE = '23503';
  END IF;
  IF p_reserved_at < selected_attempt.started_at THEN
    RAISE EXCEPTION 'reservation timestamp cannot precede the durable provider attempt'
      USING ERRCODE = '23514';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.ai_provider_attempt_outcome AS outcome
    WHERE outcome.tenant_id = p_tenant_id AND outcome.attempt_id = p_attempt_id
  ) INTO attempt_has_outcome;

  -- Pick a pot from trusted durable provenance, never model text or a caller budget-key argument.
  -- Existing reservations remain immutable on replay, including pre-cutover attempts.
  SELECT reservation.budget_key INTO selected_budget_key
  FROM public.ai_budget_reservation AS reservation
  WHERE reservation.tenant_id = p_tenant_id AND reservation.attempt_id = p_attempt_id
    AND reservation.budget_key IN ('ai-cost-total', 'ai-cost-test')
  ORDER BY reservation.reserved_at, reservation.id LIMIT 1;
  IF selected_budget_key IS NULL THEN
    IF selected_attempt.run_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      attempt_run_uuid := selected_attempt.run_id::uuid;
    END IF;
    IF selected_attempt.trace_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      attempt_trace_uuid := selected_attempt.trace_id::uuid;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.agent_session_run AS run
      WHERE run.tenant_id = p_tenant_id
        AND (run.id = attempt_run_uuid OR run.id = attempt_trace_uuid
          OR run.chat_turn_id = attempt_trace_uuid)
        AND (run.tool_scope_snapshot_json ->> 'origin' IN ('acceptance', 'lane_test')
          OR run.tool_scope_snapshot_json ->> 'test_actor' ~ '^lane:[a-z0-9][a-z0-9:-]{0,47}$')
    ) OR EXISTS (
      -- Utility can run before the run snapshot exists. This is the validated ingress envelope;
      -- its markers are consumed atomically into the snapshot by createRunRecord.
      SELECT 1 FROM public.chat_turn AS turn
      JOIN public.agent_session_pending_event AS event
        ON event.tenant_id = turn.tenant_id
        AND event.event_type = 'chat.message.created'
        AND (turn.agent_session_id IS NULL OR event.session_id = turn.agent_session_id)
        AND event.event_payload ->> 'chat_turn_id' = turn.id::text
        AND event.event_payload ->> 'message_id' = turn.user_message_id::text
        AND event.dedupe_key = 'chat:user_message:' || turn.thread_id::text || ':' || turn.user_message_id::text
      WHERE turn.tenant_id = p_tenant_id AND turn.id = attempt_trace_uuid
        AND (event.event_payload ->> 'run_origin' IN ('acceptance', 'lane_test')
          OR event.event_payload ->> 'test_actor' ~ '^lane:[a-z0-9][a-z0-9:-]{0,47}$')
    ) THEN
      selected_budget_key := 'ai-cost-test';
    ELSE
      SELECT reservation.budget_key INTO selected_budget_key
      FROM public.ai_budget_reservation AS reservation
      WHERE reservation.tenant_id = p_tenant_id
        AND reservation.attempt_id = selected_attempt.parent_attempt_id
        AND reservation.budget_key IN ('ai-cost-total', 'ai-cost-test')
      ORDER BY reservation.reserved_at, reservation.id LIMIT 1;
      selected_budget_key := coalesce(selected_budget_key, 'ai-cost-total');
    END IF;
  END IF;

  FOR selected_policy IN
    WITH candidates AS (
      SELECT
        policy.*,
        CASE WHEN policy.scope = 'tenant' THEN 2 ELSE 1 END AS precedence
      FROM public.ai_budget_policy_version AS policy
      WHERE (policy.budget_key NOT IN ('ai-cost-total', 'ai-cost-test')
          OR policy.budget_key = selected_budget_key)
        AND policy.effective_from <= selected_attempt.started_at
        AND selected_attempt.started_at < policy.effective_until
        AND (
          policy.scope = 'platform'
          OR (policy.scope = 'tenant' AND policy.tenant_id = p_tenant_id)
        )
    ), ranked AS (
      SELECT candidates.*,
        row_number() OVER (
          PARTITION BY candidates.budget_key, candidates.currency,
            candidates.period_kind, candidates.period_timezone
          ORDER BY candidates.precedence DESC, candidates.id
        ) AS rank
      FROM candidates
    )
    SELECT
      ranked.id, ranked.scope, ranked.tenant_id, ranked.budget_key, ranked.currency,
      ranked.limit_micros, ranked.warning_threshold_bps, ranked.period_kind,
      ranked.period_timezone, ranked.mode, ranked.effective_from, ranked.effective_until,
      ranked.source_revision, ranked.created_by, ranked.created_at
    FROM ranked
    WHERE ranked.rank = 1
    ORDER BY ranked.budget_key, ranked.currency, ranked.period_kind,
      ranked.period_timezone, ranked.id
  LOOP
    IF selected_policy.period_kind = 'day' THEN
      calculated_period_start :=
        date_trunc('day', selected_attempt.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      calculated_period_end := calculated_period_start + INTERVAL '1 day';
    ELSE
      calculated_period_start :=
        date_trunc('month', selected_attempt.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      calculated_period_end := calculated_period_start + INTERVAL '1 month';
    END IF;

    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        p_tenant_id::TEXT || ':' || selected_policy.budget_key || ':'
          || selected_policy.currency || ':' || selected_policy.period_kind || ':'
          || selected_policy.period_timezone || ':'
          || EXTRACT(EPOCH FROM calculated_period_start)::BIGINT::TEXT,
        0
      )
    );

    calculated_estimate := NULL;
    calculated_quality := 'unknown';
    selected_price := NULL;
    IF p_estimate_quantity IS NOT NULL THEN
      SELECT price.* INTO selected_price
      FROM public.ai_pricing_version AS price
      WHERE price.resolved_provider = selected_attempt.resolved_provider
        AND price.exact_model = selected_attempt.resolved_model
        AND price.protocol = selected_attempt.protocol
        AND price.sku = p_estimate_sku
        AND price.unit = p_estimate_unit
        AND price.currency = selected_policy.currency
        AND price.effective_from <= selected_attempt.started_at
        AND selected_attempt.started_at < price.effective_until
        AND (
          price.scope = 'platform'
          OR (price.scope = 'tenant' AND price.tenant_id = p_tenant_id)
        )
        AND (
          price.credential_alias IS NULL
          OR price.credential_alias = selected_attempt.credential_id
        )
      ORDER BY
        CASE
          WHEN price.scope = 'tenant'
            AND price.credential_alias = selected_attempt.credential_id THEN 4
          WHEN price.scope = 'tenant' AND price.credential_alias IS NULL THEN 3
          WHEN price.scope = 'platform'
            AND price.credential_alias = selected_attempt.credential_id THEN 2
          ELSE 1
        END DESC,
        price.id
      LIMIT 1;

      IF selected_price.id IS NOT NULL THEN
        calculated_amount := floor(
          (
            selected_price.rate_micros::NUMERIC * p_estimate_quantity::NUMERIC * 2
            + selected_price.unit_quantity::NUMERIC
          ) / (selected_price.unit_quantity::NUMERIC * 2)
        );
        IF calculated_amount <= 9223372036854775807::NUMERIC THEN
          calculated_estimate := calculated_amount::BIGINT;
          calculated_quality := CASE WHEN p_estimate_complete THEN 'known' ELSE 'partial' END;
        ELSE
          selected_price := NULL;
        END IF;
      END IF;
    END IF;

    SELECT * INTO existing_reservation
    FROM public.ai_budget_reservation AS reservation
    WHERE reservation.tenant_id = p_tenant_id
      AND reservation.attempt_id = p_attempt_id
      AND reservation.budget_key = selected_policy.budget_key
      AND reservation.currency = selected_policy.currency
      AND reservation.period_kind = selected_policy.period_kind
      AND reservation.period_timezone = selected_policy.period_timezone
      AND reservation.period_start = calculated_period_start;

    IF FOUND THEN
      IF existing_reservation.idempotency_key IS DISTINCT FROM p_idempotency_key
        OR existing_reservation.estimate_sku IS DISTINCT FROM p_estimate_sku
        OR existing_reservation.estimate_unit IS DISTINCT FROM p_estimate_unit
        OR existing_reservation.estimate_quantity IS DISTINCT FROM p_estimate_quantity
        OR existing_reservation.estimate_complete IS DISTINCT FROM p_estimate_complete
      THEN
        RAISE EXCEPTION 'budget reservation idempotency conflict' USING ERRCODE = '23514';
      END IF;
      reservation_id := existing_reservation.id;
      policy_version_id := existing_reservation.policy_version_id;
      budget_key := existing_reservation.budget_key;
      currency := existing_reservation.currency;
      policy_mode := existing_reservation.policy_mode;
      period_start := existing_reservation.period_start;
      period_end := existing_reservation.period_end;
      estimate_amount_micros := existing_reservation.estimate_amount_micros;
      estimate_quality := existing_reservation.estimate_quality;
      limit_micros := existing_reservation.decision_limit_micros;
      current_known_liability_micros :=
        existing_reservation.decision_known_liability_micros;
      current_unknown_liability_count :=
        existing_reservation.decision_unknown_liability_count;
      utilization_bps := existing_reservation.decision_utilization_bps;
      warning := existing_reservation.decision_warning;
      would_block := existing_reservation.decision_would_block;
      decision_quality := existing_reservation.decision_quality;
      duplicate := true;
      RETURN NEXT;
      CONTINUE;
    ELSE
      IF attempt_has_outcome THEN
        RAISE EXCEPTION 'cannot create a reservation after a terminal provider outcome'
          USING ERRCODE = '23514';
      END IF;

      -- A missing historical period is corruption, never permission to start from zero.
      -- The existing advisory period lock serializes empty-period initialization.
      INSERT INTO public.ai_budget_period_counter (
        tenant_id, budget_key, currency, period_kind, period_timezone, period_start
      )
      SELECT p_tenant_id, selected_policy.budget_key, selected_policy.currency,
        selected_policy.period_kind, selected_policy.period_timezone, calculated_period_start
      WHERE NOT EXISTS (
        SELECT 1 FROM public.ai_budget_reservation AS historical
        WHERE historical.tenant_id = p_tenant_id
          AND historical.budget_key = selected_policy.budget_key
          AND historical.currency = selected_policy.currency
          AND historical.period_kind = selected_policy.period_kind
          AND historical.period_timezone = selected_policy.period_timezone
          AND historical.period_start = calculated_period_start
      )
      ON CONFLICT DO NOTHING;

      -- Lock before reading the current projection. The reserve event below owns the
      -- actual increment; the immutable decision includes this estimate exactly once.
      UPDATE public.ai_budget_period_counter AS counter
      SET known_liability_micros = counter.known_liability_micros
      WHERE counter.tenant_id = p_tenant_id
        AND counter.budget_key = selected_policy.budget_key
        AND counter.currency = selected_policy.currency
        AND counter.period_kind = selected_policy.period_kind
        AND counter.period_timezone = selected_policy.period_timezone
        AND counter.period_start = calculated_period_start
      RETURNING counter.known_liability_micros, counter.unknown_liability_count
        INTO known_total, unknown_total;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'budget period counter missing for historical reservations'
          USING ERRCODE = '23514';
      END IF;

      known_total := known_total + COALESCE(calculated_estimate, 0)::NUMERIC;
      unknown_total := unknown_total
        + CASE WHEN calculated_quality = 'known' THEN 0 ELSE 1 END;
      limit_micros := selected_policy.limit_micros;
      current_known_liability_micros := known_total;
      current_unknown_liability_count := unknown_total;
      utilization_bps := floor(known_total * 10000 / selected_policy.limit_micros::NUMERIC);
      warning := known_total * 10000
        >= selected_policy.limit_micros::NUMERIC * selected_policy.warning_threshold_bps;
      would_block := known_total > selected_policy.limit_micros::NUMERIC;
      decision_quality := CASE
        WHEN unknown_total = 0 THEN 'complete'
        WHEN known_total > 0 THEN 'partial'
        ELSE 'unknown'
      END;

      INSERT INTO public.ai_budget_reservation (
        tenant_id,
        attempt_id,
        policy_version_id,
        budget_key,
        currency,
        policy_mode,
        period_kind,
        period_timezone,
        period_start,
        period_end,
        estimate_sku,
        estimate_unit,
        estimate_quantity,
        estimate_complete,
        estimate_amount_micros,
        estimate_quality,
        estimate_price_version_id,
        decision_limit_micros,
        decision_known_liability_micros,
        decision_unknown_liability_count,
        decision_utilization_bps,
        decision_warning,
        decision_would_block,
        decision_quality,
        decision_recorded_at,
        idempotency_key,
        reserved_at,
        created_at
      ) VALUES (
        p_tenant_id,
        p_attempt_id,
        selected_policy.id,
        selected_policy.budget_key,
        selected_policy.currency,
        selected_policy.mode,
        selected_policy.period_kind,
        selected_policy.period_timezone,
        calculated_period_start,
        calculated_period_end,
        p_estimate_sku,
        p_estimate_unit,
        p_estimate_quantity,
        p_estimate_complete,
        calculated_estimate,
        calculated_quality,
        selected_price.id,
        selected_policy.limit_micros,
        known_total,
        unknown_total,
        utilization_bps,
        warning,
        would_block,
        decision_quality,
        p_reserved_at,
        p_idempotency_key,
        p_reserved_at,
        p_reserved_at
      ) RETURNING * INTO existing_reservation;

      INSERT INTO public.ai_budget_reservation_event (
        tenant_id,
        reservation_id,
        attempt_id,
        idempotency_key,
        lifecycle_state,
        liability_amount_micros,
        liability_quality,
        actual_amount_micros,
        cost_event_count,
        delivery_state,
        reason_code,
        observed_at
      ) VALUES (
        p_tenant_id,
        existing_reservation.id,
        p_attempt_id,
        p_idempotency_key,
        'reserve',
        calculated_estimate,
        calculated_quality,
        NULL,
        0,
        'not_sent',
        CASE calculated_quality
          WHEN 'known' THEN 'pre_egress_estimate_known'
          WHEN 'partial' THEN 'pre_egress_estimate_partial'
          ELSE 'pre_egress_estimate_unknown'
        END,
        p_reserved_at
      );
      duplicate := false;
    END IF;

    reservation_id := existing_reservation.id;
    policy_version_id := selected_policy.id;
    budget_key := selected_policy.budget_key;
    currency := selected_policy.currency;
    policy_mode := selected_policy.mode;
    period_start := calculated_period_start;
    period_end := calculated_period_end;
    estimate_amount_micros := calculated_estimate;
    estimate_quality := calculated_quality;
    RETURN NEXT;
  END LOOP;
END;
$function$;

CREATE FUNCTION public.app_supersede_ai_test_budget_policy_v1(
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
    AND policy.budget_key = 'ai-cost-test'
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
    AND policy.budget_key = 'ai-cost-test'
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
    'tenant', acting_tenant, 'ai-cost-test', 'USD', new_limit_micros, p_warning_threshold_bps,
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


ALTER FUNCTION public.app_supersede_ai_test_budget_policy_v1(text,numeric,integer,text)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_supersede_ai_test_budget_policy_v1(text,numeric,integer,text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_supersede_ai_test_budget_policy_v1(text,numeric,integer,text)
  TO sara_app;
-- app_reserve_ai_budget_observe_v2 retains its owner/ACLs; wrappers, settlement, release and
-- maintain_ai_budget_period_counter remain the single existing accounting path.
