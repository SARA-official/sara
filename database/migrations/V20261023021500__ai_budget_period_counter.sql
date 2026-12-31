-- Decided 2026-10-23 02:05Z, item 5.13: use a migration-role-owned v2
-- reservation entry point; never replace, transfer or elevate the postgres-owned functions.
-- The unchanged caller contract retains durable denied decisions and evidenced release.
-- The projection is exactly the latest-event liability aggregate, including partial amounts;
-- reservations with no events contribute zero, not their estimates. Accounting imports remain
-- separate evidence and are not added again. No provider/runtime activation occurs here.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE TEMP TABLE ai_budget_counter_old_function_guard ON COMMIT DROP AS
SELECT procedure.oid, md5(pg_get_functiondef(procedure.oid)) AS definition_hash,
  procedure.proowner, procedure.proacl, procedure.proconfig
FROM pg_proc AS procedure JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
WHERE namespace.nspname = 'public' AND procedure.proname IN (
  'app_reserve_ai_budget', 'app_reserve_ai_budget_observe',
  'app_transition_ai_budget_reservations_observe', 'app_release_ai_budget_not_delivered_observe',
  'app_release_ai_budget_provider_failure_observe', 'app_expire_ai_budget_reservations_observe'
);

-- Block reservation/event inserts throughout seed + trigger installation. Restore FORCE RLS
-- before leaving this transaction; migration-owner visibility is temporary and seed-only.
LOCK TABLE public.ai_budget_reservation, public.ai_budget_reservation_event
  IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE public.ai_budget_period_counter (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  budget_key text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  period_kind text NOT NULL CHECK (period_kind IN ('day', 'month')),
  period_timezone text NOT NULL CHECK (period_timezone = 'UTC'),
  period_start timestamptz NOT NULL CHECK (isfinite(period_start)),
  known_liability_micros numeric NOT NULL DEFAULT 0 CHECK (
    known_liability_micros >= 0 AND known_liability_micros = trunc(known_liability_micros)),
  unknown_liability_count bigint NOT NULL DEFAULT 0 CHECK (unknown_liability_count >= 0),
  PRIMARY KEY (tenant_id, budget_key, currency, period_kind, period_timezone, period_start)
);
ALTER TABLE public.ai_budget_period_counter OWNER TO sara_migration_admin;
ALTER TABLE public.ai_budget_period_counter ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_budget_period_counter FROM PUBLIC, sara_app, service_role;
-- This is an internal authority projection, not a new runtime table-access surface.
-- Runtime callers retain only EXECUTE on the scoped reservation functions below.
CREATE POLICY ai_budget_period_counter_authority_v1
  ON public.ai_budget_period_counter FOR ALL TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

ALTER TABLE public.ai_budget_reservation NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_budget_reservation_event NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.ai_budget_period_counter (
  tenant_id, budget_key, currency, period_kind, period_timezone, period_start,
  known_liability_micros, unknown_liability_count
)
SELECT reservation.tenant_id, reservation.budget_key, reservation.currency,
  reservation.period_kind, reservation.period_timezone, reservation.period_start,
  COALESCE(sum(COALESCE(latest.liability_amount_micros, 0)::numeric), 0),
  count(*) FILTER (WHERE latest.liability_quality <> 'known')::bigint
FROM public.ai_budget_reservation AS reservation
LEFT JOIN LATERAL (
  SELECT event.liability_amount_micros, event.liability_quality
  FROM public.ai_budget_reservation_event AS event
  WHERE event.tenant_id = reservation.tenant_id AND event.reservation_id = reservation.id
  ORDER BY event.event_sequence DESC LIMIT 1
) AS latest ON true
GROUP BY reservation.tenant_id, reservation.budget_key, reservation.currency,
  reservation.period_kind, reservation.period_timezone, reservation.period_start;
ALTER TABLE public.ai_budget_reservation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_budget_reservation_event FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_budget_period_counter FORCE ROW LEVEL SECURITY;

-- Same scoped-definer pattern as V20261015143509. Owners already hold table ACLs;
-- FORCE RLS additionally requires these explicit tenant/platform-select policies.
CREATE POLICY ai_provider_attempt_budget_v2_select
  ON public.ai_provider_attempt FOR SELECT TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_provider_attempt_budget_v2_lock
  ON public.ai_provider_attempt FOR UPDATE TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_policy_version_budget_v2_select
  ON public.ai_budget_policy_version FOR SELECT TO sara_migration_admin
  USING (scope = 'platform' OR tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_pricing_version_budget_v2_select
  ON public.ai_pricing_version FOR SELECT TO sara_migration_admin
  USING (scope = 'platform' OR tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_reservation_budget_v2_insert
  ON public.ai_budget_reservation FOR INSERT TO sara_migration_admin
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_reservation_event_budget_v2_reserve_insert
  ON public.ai_budget_reservation_event FOR INSERT TO sara_migration_admin
  WITH CHECK (tenant_id = public.app_current_tenant_id()
    AND lifecycle_state = 'reserve' AND delivery_state = 'not_sent');
-- Reservation/event/outcome SELECT policies for this owner already exist in
-- V20261015143509 and are required before this migration.

CREATE FUNCTION public.maintain_ai_budget_period_counter()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $counter$
DECLARE
  selected_reservation public.ai_budget_reservation%ROWTYPE;
  latest_sequence bigint;
  previous_amount numeric := 0;
  previous_unknown bigint := 0;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'active tenant context does not authorize budget counter update'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO selected_reservation FROM public.ai_budget_reservation
  WHERE tenant_id = NEW.tenant_id AND id = NEW.reservation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'budget counter event reservation is unavailable' USING ERRCODE = '23503';
  END IF;

  -- Lock first; subsequent volatile SPI reads acquire fresh READ COMMITTED snapshots.
  -- An older sequence committing after a newer one must not overwrite that projection.
  UPDATE public.ai_budget_period_counter AS counter
  SET known_liability_micros = counter.known_liability_micros
  WHERE counter.tenant_id = selected_reservation.tenant_id
    AND counter.budget_key = selected_reservation.budget_key
    AND counter.currency = selected_reservation.currency
    AND counter.period_kind = selected_reservation.period_kind
    AND counter.period_timezone = selected_reservation.period_timezone
    AND counter.period_start = selected_reservation.period_start;
  IF NOT FOUND THEN
    -- Keep the old entry point safe during cutover/rollback. Its first event in a genuinely
    -- empty period may precede v2 initialization. Existing historical events forbid zero seed.
    INSERT INTO public.ai_budget_period_counter (
      tenant_id, budget_key, currency, period_kind, period_timezone, period_start
    )
    SELECT selected_reservation.tenant_id, selected_reservation.budget_key,
      selected_reservation.currency, selected_reservation.period_kind,
      selected_reservation.period_timezone, selected_reservation.period_start
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ai_budget_reservation AS historical
      JOIN public.ai_budget_reservation_event AS history
        ON history.tenant_id = historical.tenant_id AND history.reservation_id = historical.id
      WHERE historical.tenant_id = selected_reservation.tenant_id
        AND historical.budget_key = selected_reservation.budget_key
        AND historical.currency = selected_reservation.currency
        AND historical.period_kind = selected_reservation.period_kind
        AND historical.period_timezone = selected_reservation.period_timezone
        AND historical.period_start = selected_reservation.period_start
        AND history.event_sequence <> NEW.event_sequence
    ) ON CONFLICT DO NOTHING;
    UPDATE public.ai_budget_period_counter AS counter
    SET known_liability_micros = counter.known_liability_micros
    WHERE counter.tenant_id = selected_reservation.tenant_id
      AND counter.budget_key = selected_reservation.budget_key
      AND counter.currency = selected_reservation.currency
      AND counter.period_kind = selected_reservation.period_kind
      AND counter.period_timezone = selected_reservation.period_timezone
      AND counter.period_start = selected_reservation.period_start;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'budget period counter missing for historical events' USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT event.event_sequence INTO latest_sequence
  FROM public.ai_budget_reservation_event AS event
  WHERE event.tenant_id = NEW.tenant_id AND event.reservation_id = NEW.reservation_id
  ORDER BY event.event_sequence DESC LIMIT 1;
  IF latest_sequence IS DISTINCT FROM NEW.event_sequence THEN RETURN NEW; END IF;

  SELECT COALESCE(event.liability_amount_micros, 0)::numeric,
    CASE WHEN event.liability_quality = 'known' THEN 0 ELSE 1 END::bigint
    INTO previous_amount, previous_unknown
  FROM public.ai_budget_reservation_event AS event
  WHERE event.tenant_id = NEW.tenant_id AND event.reservation_id = NEW.reservation_id
    AND event.event_sequence < NEW.event_sequence
  ORDER BY event.event_sequence DESC LIMIT 1;
  IF NOT FOUND THEN previous_amount := 0; previous_unknown := 0; END IF;

  UPDATE public.ai_budget_period_counter AS counter
  SET known_liability_micros = counter.known_liability_micros
      + COALESCE(NEW.liability_amount_micros, 0)::numeric - previous_amount,
    unknown_liability_count = counter.unknown_liability_count
      + CASE WHEN NEW.liability_quality = 'known' THEN 0 ELSE 1 END - previous_unknown
  WHERE counter.tenant_id = selected_reservation.tenant_id
    AND counter.budget_key = selected_reservation.budget_key
    AND counter.currency = selected_reservation.currency
    AND counter.period_kind = selected_reservation.period_kind
    AND counter.period_timezone = selected_reservation.period_timezone
    AND counter.period_start = selected_reservation.period_start;
  RETURN NEW;
END;
$counter$;
ALTER FUNCTION public.maintain_ai_budget_period_counter() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.maintain_ai_budget_period_counter() FROM PUBLIC, sara_app, service_role;
CREATE TRIGGER ai_budget_period_counter_event_insert
AFTER INSERT ON public.ai_budget_reservation_event
FOR EACH ROW EXECUTE FUNCTION public.maintain_ai_budget_period_counter();

CREATE FUNCTION public.app_reserve_ai_budget_observe_v2(p_tenant_id uuid, p_attempt_id uuid, p_idempotency_key text, p_estimate_sku text, p_estimate_unit text, p_estimate_quantity bigint, p_estimate_complete boolean, p_reserved_at timestamp with time zone) RETURNS TABLE(reservation_id uuid, policy_version_id uuid, budget_key text, currency text, policy_mode text, period_start timestamp with time zone, period_end timestamp with time zone, estimate_amount_micros bigint, estimate_quality text, limit_micros bigint, current_known_liability_micros numeric, current_unknown_liability_count bigint, utilization_bps numeric, warning boolean, would_block boolean, decision_quality text, duplicate boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $_$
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

  FOR selected_policy IN
    WITH candidates AS (
      SELECT
        policy.*,
        CASE WHEN policy.scope = 'tenant' THEN 2 ELSE 1 END AS precedence
      FROM public.ai_budget_policy_version AS policy
      WHERE policy.effective_from <= selected_attempt.started_at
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
$_$;


CREATE FUNCTION public.app_reserve_ai_budget_v2(p_tenant_id uuid, p_attempt_id uuid, p_idempotency_key text, p_estimate_sku text, p_estimate_unit text, p_estimate_quantity bigint, p_estimate_complete boolean, p_reserved_at timestamp with time zone) RETURNS TABLE(reservation_id uuid, policy_version_id uuid, budget_key text, currency text, policy_mode text, period_start timestamp with time zone, period_end timestamp with time zone, estimate_amount_micros bigint, estimate_quality text, limit_micros bigint, current_known_liability_micros numeric, current_unknown_liability_count bigint, utilization_bps numeric, warning boolean, would_block boolean, decision_quality text, duplicate boolean)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  SELECT *
  FROM public.app_reserve_ai_budget_observe_v2(
    p_tenant_id,
    p_attempt_id,
    p_idempotency_key,
    p_estimate_sku,
    p_estimate_unit,
    p_estimate_quantity,
    p_estimate_complete,
    p_reserved_at
  );
$$;


ALTER FUNCTION public.app_reserve_ai_budget_observe_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_reserve_ai_budget_observe_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_reserve_ai_budget_observe_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) TO sara_app, service_role;
ALTER FUNCTION public.app_reserve_ai_budget_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_reserve_ai_budget_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_reserve_ai_budget_v2(uuid,uuid,text,text,text,bigint,boolean,timestamptz) TO sara_app, service_role;

DO $old_function_postcondition$
BEGIN
  IF (SELECT count(*) FROM pg_temp.ai_budget_counter_old_function_guard) <> 6
    OR EXISTS (
      SELECT 1 FROM pg_temp.ai_budget_counter_old_function_guard AS saved
      LEFT JOIN pg_proc AS procedure ON procedure.oid = saved.oid
      WHERE procedure.oid IS NULL
        OR md5(pg_get_functiondef(procedure.oid)) IS DISTINCT FROM saved.definition_hash
        OR procedure.proowner IS DISTINCT FROM saved.proowner
        OR procedure.proacl IS DISTINCT FROM saved.proacl
        OR procedure.proconfig IS DISTINCT FROM saved.proconfig
    )
  THEN
    RAISE EXCEPTION 'existing budget authority definition/owner/ACL changed';
  END IF;
END;
$old_function_postcondition$;
