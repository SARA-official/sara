-- Release AI budget reservations whose provider call failed without delivering a completion:
-- an HTTP 429/5xx error response, or a provider timeout with no response, and in both cases no
-- reported usage and no priced cost event. Until now such attempts kept their full estimate as
-- unknown liability (2026-10-15 01:10-01:19Z DeepSeek outage: 7 attempts, 2.78 USD per budget).
--
-- The existing pre-transport release function (app_release_ai_budget_not_delivered_observe) is
-- owned by postgres and cannot be replaced by the migration role, so it stays byte-identical. This
-- adds a separate, narrow SECURITY DEFINER function owned by sara_migration_admin, plus
-- tenant-scoped policies that admit that role to exactly the rows the function reads and writes
-- (the same standing-policy pattern as the work-capture purge functions).
SET LOCAL lock_timeout = '2s';

CREATE POLICY ai_provider_attempt_outcome_failure_release_select_v1
 ON public.ai_provider_attempt_outcome FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY ai_usage_cost_event_failure_release_select_v1
 ON public.ai_usage_cost_event FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY ai_budget_reservation_failure_release_select_v1
 ON public.ai_budget_reservation FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY ai_budget_reservation_event_failure_release_select_v1
 ON public.ai_budget_reservation_event FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY ai_budget_reservation_event_failure_release_insert_v1
 ON public.ai_budget_reservation_event FOR INSERT TO sara_migration_admin
 WITH CHECK (
  tenant_id = public.app_current_tenant_id()
  AND lifecycle_state = 'release'
  AND delivery_state = 'not_delivered'
  AND reason_code IN ('provider_error_no_usage', 'provider_timeout_no_response')
 );

CREATE FUNCTION public.app_release_ai_budget_provider_failure_observe(
  p_tenant_id uuid,
  p_attempt_id uuid,
  p_proof_code text,
  p_observed_at timestamp with time zone,
  p_idempotency_key text
)
RETURNS TABLE(reservation_id uuid, policy_version_id uuid, currency text, lifecycle_state text, liability_amount_micros bigint, liability_quality text, duplicate boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  selected_reservation public.ai_budget_reservation%ROWTYPE;
  latest_event public.ai_budget_reservation_event%ROWTYPE;
  existing_event public.ai_budget_reservation_event%ROWTYPE;
  proof_outcome public.ai_provider_attempt_outcome%ROWTYPE;
  release_reason_code TEXT;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'active tenant context does not authorize budget release'
      USING ERRCODE = '42501';
  END IF;
  IF p_proof_code NOT IN ('provider_error_no_usage', 'provider_timeout_no_response')
    OR p_observed_at IS NULL
    OR NOT isfinite(p_observed_at)
    OR p_idempotency_key IS NULL
    OR char_length(p_idempotency_key) NOT BETWEEN 1 AND 200
    OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:/=@+-]*$'
  THEN
    RAISE EXCEPTION 'invalid provider-failure release input' USING ERRCODE = '22023';
  END IF;
  release_reason_code := p_proof_code;

  SELECT * INTO proof_outcome
  FROM public.ai_provider_attempt_outcome AS outcome
  WHERE outcome.tenant_id = p_tenant_id AND outcome.attempt_id = p_attempt_id;
  IF NOT FOUND
    -- The two proofs, each over immutable outcome evidence.
    OR NOT (
      (
        p_proof_code = 'provider_error_no_usage'
        AND proof_outcome.terminal_status = 'failed'
        AND proof_outcome.http_status IS NOT NULL
        AND (proof_outcome.http_status = 429 OR proof_outcome.http_status BETWEEN 500 AND 599)
      )
      OR (
        p_proof_code = 'provider_timeout_no_response'
        AND proof_outcome.terminal_status IN ('timed_out', 'failed')
        AND proof_outcome.error_code IN ('PROVIDER_TIMEOUT', 'PROVIDER_EGRESS_TIMEOUT')
        AND proof_outcome.http_status IS NULL
      )
    )
    -- No completion and no usage of any kind.
    OR proof_outcome.usage_quality IS DISTINCT FROM 'unknown'
    OR proof_outcome.input_tokens IS NOT NULL
    OR proof_outcome.cached_input_tokens IS NOT NULL
    OR proof_outcome.cache_write_input_tokens IS NOT NULL
    OR proof_outcome.output_tokens IS NOT NULL
    OR proof_outcome.reasoning_tokens IS NOT NULL
    OR proof_outcome.total_tokens IS NOT NULL
    OR proof_outcome.audio_input_tokens IS NOT NULL
    OR proof_outcome.audio_output_tokens IS NOT NULL
    OR proof_outcome.other_units IS DISTINCT FROM '{}'::JSONB
    OR proof_outcome.raw_provider_usage IS NOT NULL
    -- An 'unknown' cost event (amount NULL, "missing_usage") is allowed; any priced one is not.
    OR EXISTS (
      SELECT 1 FROM public.ai_usage_cost_event AS cost
      WHERE cost.tenant_id = p_tenant_id AND cost.attempt_id = p_attempt_id
        AND (cost.event_type IS DISTINCT FROM 'unknown' OR cost.amount_micros IS NOT NULL)
    )
  THEN
    RAISE EXCEPTION 'durable provider outcome does not prove a failure without delivery'
      USING ERRCODE = '23514';
  END IF;

  FOR selected_reservation IN
    SELECT reservation.*
    FROM public.ai_budget_reservation AS reservation
    WHERE reservation.tenant_id = p_tenant_id
      AND reservation.attempt_id = p_attempt_id
    ORDER BY reservation.budget_key, reservation.currency,
      reservation.period_kind, reservation.period_start, reservation.id
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        p_tenant_id::TEXT || ':' || selected_reservation.budget_key || ':'
          || selected_reservation.currency || ':' || selected_reservation.period_kind || ':'
          || selected_reservation.period_timezone || ':'
          || EXTRACT(EPOCH FROM selected_reservation.period_start)::BIGINT::TEXT,
        0
      )
    );

    SELECT * INTO existing_event
    FROM public.ai_budget_reservation_event AS event
    WHERE event.tenant_id = p_tenant_id
      AND event.reservation_id = selected_reservation.id
      AND event.idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF existing_event.lifecycle_state IS DISTINCT FROM 'release'
        OR existing_event.reason_code IS DISTINCT FROM release_reason_code
      THEN
        RAISE EXCEPTION 'budget release idempotency conflict' USING ERRCODE = '23514';
      END IF;
      reservation_id := selected_reservation.id;
      policy_version_id := selected_reservation.policy_version_id;
      currency := selected_reservation.currency;
      lifecycle_state := existing_event.lifecycle_state;
      liability_amount_micros := existing_event.liability_amount_micros;
      liability_quality := existing_event.liability_quality;
      duplicate := true;
      RETURN NEXT;
      CONTINUE;
    END IF;

    SELECT * INTO latest_event
    FROM public.ai_budget_reservation_event AS event
    WHERE event.tenant_id = p_tenant_id
      AND event.reservation_id = selected_reservation.id
    ORDER BY event.event_sequence DESC
    LIMIT 1;
    IF latest_event.lifecycle_state IN ('settle', 'release') THEN
      RAISE EXCEPTION 'budget reservation is already terminal' USING ERRCODE = '23514';
    END IF;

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
      selected_reservation.id,
      p_attempt_id,
      p_idempotency_key,
      'release',
      0,
      'known',
      NULL,
      0,
      'not_delivered',
      release_reason_code,
      p_observed_at
    ) RETURNING * INTO existing_event;

    reservation_id := selected_reservation.id;
    policy_version_id := selected_reservation.policy_version_id;
    currency := selected_reservation.currency;
    lifecycle_state := existing_event.lifecycle_state;
    liability_amount_micros := existing_event.liability_amount_micros;
    liability_quality := existing_event.liability_quality;
    duplicate := false;
    RETURN NEXT;
  END LOOP;
END;
$$;

ALTER FUNCTION public.app_release_ai_budget_provider_failure_observe(uuid, uuid, text, timestamp with time zone, text) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_release_ai_budget_provider_failure_observe(uuid, uuid, text, timestamp with time zone, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_ai_budget_provider_failure_observe(uuid, uuid, text, timestamp with time zone, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.app_release_ai_budget_provider_failure_observe(uuid, uuid, text, timestamp with time zone, text) TO sara_app;

COMMENT ON FUNCTION public.app_release_ai_budget_provider_failure_observe(uuid, uuid, text, timestamp with time zone, text) IS 'Releases liability only when a narrow proof code matches immutable provider outcome evidence of a 429/5xx error or timeout with no usage and no priced cost event.';
