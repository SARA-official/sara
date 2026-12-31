-- Terminal evidence, not reservation age, closes a provider budget liability. The existing
-- counter trigger remains the sole projection writer. No policy limit or historical cost is edited.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE POLICY ai_budget_capacity_release_insert_v1
 ON public.ai_budget_reservation_event FOR INSERT TO sara_migration_admin
 WITH CHECK (tenant_id = public.app_current_tenant_id()
   AND lifecycle_state = 'release' AND delivery_state = 'not_delivered'
   AND reason_code = 'provider_capacity_rejection_no_usage');

CREATE OR REPLACE FUNCTION public.app_release_ai_budget_provider_failure_observe(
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
  capacity_match TEXT[];
  capacity_rejected BOOLEAN := false;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'active tenant context does not authorize budget release'
      USING ERRCODE = '42501';
  END IF;
  IF p_proof_code NOT IN ('provider_error_no_usage', 'provider_timeout_no_response', 'provider_capacity_rejection_no_usage')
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
  -- A typed capacity rejection is emitted only after the runtime's strict provider diagnostic
  -- classifier. Legacy DeepSeek rejections must prove the same measured four-number arithmetic.
  IF p_proof_code = 'provider_capacity_rejection_no_usage' AND FOUND THEN
    capacity_match := regexp_match(proof_outcome.provider_error_message,
      '^This model''s maximum context length is ([1-9][0-9]*) tokens\. However, you requested ([1-9][0-9]*) tokens \(([0-9]+) in the messages, ([0-9]+) in the completion\)\. Please reduce the length of the messages or completion\.(?: \(request_id: [A-Za-z0-9_-]+\))?$');
    capacity_rejected := COALESCE(proof_outcome.error_code = 'PROVIDER_CAPACITY_REJECTED_NO_USAGE'
      OR (proof_outcome.error_code = 'PROVIDER_HTTP_ERROR'
        AND proof_outcome.provider_error_type = 'invalid_request_error'
        AND capacity_match IS NOT NULL
        AND capacity_match[1]::numeric < capacity_match[2]::numeric
        AND capacity_match[3]::numeric + capacity_match[4]::numeric = capacity_match[2]::numeric
        AND capacity_match[2]::numeric <= 9007199254740991), false);
  END IF;
  IF NOT FOUND
    -- Each proof is checked against immutable outcome evidence.
    OR (
      (
        p_proof_code = 'provider_error_no_usage'
        AND proof_outcome.terminal_status = 'failed'
        AND proof_outcome.http_status IS NOT NULL
        AND (proof_outcome.http_status = 429 OR proof_outcome.http_status BETWEEN 500 AND 599)
      )
      OR (
        p_proof_code = 'provider_capacity_rejection_no_usage'
        AND proof_outcome.terminal_status = 'failed'
        AND proof_outcome.http_status = 400
        AND capacity_rejected
      )
      OR (
        p_proof_code = 'provider_timeout_no_response'
        AND proof_outcome.terminal_status IN ('timed_out', 'failed')
        AND proof_outcome.error_code IN ('PROVIDER_TIMEOUT', 'PROVIDER_EGRESS_TIMEOUT')
        AND proof_outcome.http_status IS NULL
      )
    ) IS NOT TRUE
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


-- Existing reconciliation evidence is server-scoped, append-only and matched by request ID.
CREATE POLICY ai_usage_reconciliation_item_budget_select_v1
 ON public.ai_usage_reconciliation_item FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_usage_reconciliation_event_budget_select_v1
 ON public.ai_usage_reconciliation_event FOR SELECT TO sara_migration_admin
 USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY ai_budget_reconciliation_settle_insert_v1
 ON public.ai_budget_reservation_event FOR INSERT TO sara_migration_admin
 WITH CHECK (tenant_id = public.app_current_tenant_id()
   AND lifecycle_state = 'settle' AND liability_quality = 'known'
   AND delivery_state = 'delivered'
   AND reason_code IN ('actual_usage_reconciled', 'provider_total_reconciled'));

CREATE FUNCTION public.app_reconcile_ai_budget_attempt_observe(
 p_tenant_id uuid, p_attempt_id uuid, p_observed_at timestamptz
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $reconcile$
DECLARE
 attempt public.ai_provider_attempt%ROWTYPE;
 outcome public.ai_provider_attempt_outcome%ROWTYPE;
 reservation public.ai_budget_reservation%ROWTYPE;
 latest public.ai_budget_reservation_event%ROWTYPE;
 expected jsonb := NULL;
 input_quantity bigint;
 output_quantity bigint;
 evidence_count integer;
 evidence_amount numeric;
 evidence_digest text;
 event_key text;
 evidence_reason text;
 changed integer := 0;
BEGIN
 IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
   RAISE EXCEPTION 'active tenant context does not authorize budget reconciliation' USING ERRCODE='42501';
 END IF;
 IF p_observed_at IS NULL OR NOT isfinite(p_observed_at) THEN
   RAISE EXCEPTION 'invalid budget reconciliation timestamp' USING ERRCODE='22023';
 END IF;
 SELECT a.* INTO attempt FROM public.ai_provider_attempt a
 WHERE a.tenant_id=p_tenant_id AND a.id=p_attempt_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'budget reconciliation attempt unavailable' USING ERRCODE='23503'; END IF;
 SELECT o.* INTO outcome FROM public.ai_provider_attempt_outcome o
 WHERE o.tenant_id=p_tenant_id AND o.attempt_id=p_attempt_id;
 -- Missing outcomes/expired leases do not prove either a cost or non-delivery.
 IF NOT FOUND THEN RETURN 0; END IF;

 -- Reproduce only the already-normalized usage component split, never price or estimate here.
 -- Null/missing dimensions are not invented. Unknown usage_total markers are superseded only
 -- when every required actual component has its own immutable, priced quantity proof below.
 IF lower(attempt.protocol) LIKE '%control_plane%' THEN
   IF outcome.other_units->>'request_count' ~ '^[0-9]+$'
      AND (CASE WHEN outcome.other_units->>'request_count' ~ '^[0-9]+$'
        THEN (outcome.other_units->>'request_count')::numeric <= 9223372036854775807 ELSE false END) THEN
     expected := jsonb_build_object('request_count',(outcome.other_units->>'request_count')::bigint);
   END IF;
 ELSIF lower(attempt.protocol) LIKE '%embedding%' THEN
   IF outcome.usage_quality <> 'unknown' AND outcome.input_tokens IS NOT NULL THEN
     expected := jsonb_build_object('input_tokens',outcome.input_tokens);
   ELSIF outcome.other_units->>'item_count' ~ '^[0-9]+$'
      AND (CASE WHEN outcome.other_units->>'item_count' ~ '^[0-9]+$'
        THEN (outcome.other_units->>'item_count')::numeric <= 9223372036854775807 ELSE false END) THEN
     expected := jsonb_build_object('item_count',(outcome.other_units->>'item_count')::bigint);
   END IF;
 ELSIF outcome.usage_quality <> 'unknown' AND outcome.input_tokens IS NOT NULL AND outcome.output_tokens IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(outcome.other_units) u
     WHERE CASE WHEN u.value ~ '^[0-9]+$' THEN u.value::numeric <> 0 ELSE true END) THEN
   input_quantity := outcome.input_tokens;
   output_quantity := outcome.output_tokens;
   expected := '{}'::jsonb;
   IF COALESCE(outcome.cached_input_tokens,0)>0 THEN
     IF attempt.resolved_provider <> 'anthropic' AND lower(attempt.protocol) NOT LIKE '%anthropic%' THEN
       input_quantity := input_quantity-outcome.cached_input_tokens;
     END IF;
     expected := expected || jsonb_build_object('cached_input_tokens',outcome.cached_input_tokens);
   END IF;
   IF COALESCE(outcome.cache_write_input_tokens,0)>0 THEN
     expected := expected || jsonb_build_object('cache_write_input_tokens',outcome.cache_write_input_tokens);
   END IF;
   IF COALESCE(outcome.audio_input_tokens,0)>0 THEN
     input_quantity := input_quantity-outcome.audio_input_tokens;
     expected := expected || jsonb_build_object('audio_input_tokens',outcome.audio_input_tokens);
   END IF;
   IF COALESCE(outcome.audio_output_tokens,0)>0 THEN
     output_quantity := output_quantity-outcome.audio_output_tokens;
     expected := expected || jsonb_build_object('audio_output_tokens',outcome.audio_output_tokens);
   END IF;
   IF input_quantity < 0 OR output_quantity < 0 THEN expected := NULL;
   ELSE expected := expected || jsonb_build_object('input_tokens',input_quantity,'output_tokens',output_quantity);
   END IF;
 END IF;

 FOR reservation IN SELECT r.* FROM public.ai_budget_reservation r
   WHERE r.tenant_id=p_tenant_id AND r.attempt_id=p_attempt_id
   ORDER BY r.budget_key,r.currency,r.period_kind,r.period_timezone,r.period_start,r.id
 LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id::text||':'||reservation.budget_key||':'
     ||reservation.currency||':'||reservation.period_kind||':'||reservation.period_timezone||':'
     ||EXTRACT(EPOCH FROM reservation.period_start)::bigint::text,0));
   SELECT e.* INTO latest FROM public.ai_budget_reservation_event e
     WHERE e.tenant_id=p_tenant_id AND e.reservation_id=reservation.id
     ORDER BY e.event_sequence DESC LIMIT 1;
   IF NOT FOUND OR latest.lifecycle_state='release' THEN CONTINUE; END IF;

   -- A single exact provider total supersedes an estimated total. Repeated imports of the same
   -- provider record are deduplicated; multiple distinct totals remain ambiguous, never summed.
   WITH exact_totals AS (
     SELECT DISTINCT recon.provider_record_id,recon.amount_micros
     FROM public.ai_usage_reconciliation_current_v1 recon
     JOIN public.ai_usage_cost_event cost ON cost.tenant_id=recon.tenant_id
       AND cost.id=recon.related_cost_event_id AND cost.attempt_id=p_attempt_id
     WHERE recon.tenant_id=p_tenant_id AND recon.item_tenant_id=p_tenant_id
       AND recon.attempt_id=p_attempt_id AND recon.reconciliation_state='exact'
       AND recon.match_confidence_bps=10000 AND recon.sku='usage_total'
       AND recon.amount_micros IS NOT NULL AND recon.currency=reservation.currency
       AND recon.resolved_provider=attempt.resolved_provider
       AND recon.credential_alias IS NOT DISTINCT FROM attempt.credential_id
       AND recon.provider_request_id=outcome.provider_request_id
       AND cost.event_type='provider_reported' AND cost.currency=recon.currency
       AND cost.amount_micros=recon.amount_micros AND cost.source_ref=recon.provider_record_id
       AND cost.sku='usage_total'
   ) SELECT count(*)::integer, sum(amount_micros),
       md5(string_agg(provider_record_id||':'||amount_micros::text,',' ORDER BY provider_record_id,amount_micros))
     INTO evidence_count,evidence_amount,evidence_digest FROM exact_totals;
   evidence_reason := 'provider_total_reconciled';
   IF evidence_count > 1 THEN CONTINUE; END IF;
   IF evidence_count <> 1 THEN
     -- An existing settled actual component total is already stronger than another identical
     -- component calculation. Only exact provider billing may replace it.
     IF latest.lifecycle_state='settle' OR expected IS NULL THEN CONTINUE; END IF;
     SELECT count(*)::integer,sum(cost.amount_micros),
       md5(string_agg(cost.id::text,',' ORDER BY cost.id))
       INTO evidence_count,evidence_amount,evidence_digest
     FROM public.ai_usage_cost_event cost JOIN jsonb_each_text(expected) component
       ON component.key=cost.sku AND cost.quantity::numeric=component.value::numeric
     WHERE cost.tenant_id=p_tenant_id AND cost.attempt_id=p_attempt_id
       AND cost.currency=reservation.currency AND cost.event_type='estimated'
       AND cost.amount_micros IS NOT NULL AND cost.source_ref=p_attempt_id::text
       AND cost.idempotency_key=p_attempt_id::text||'.actual.'||reservation.currency||'.'||cost.sku
       AND cost.unit=CASE cost.sku WHEN 'request_count' THEN 'request' WHEN 'item_count' THEN 'item' ELSE 'token' END;
     IF evidence_count <> (SELECT count(*) FROM jsonb_object_keys(expected)) THEN CONTINUE; END IF;
     IF EXISTS (SELECT 1 FROM public.ai_usage_cost_event extra
       WHERE extra.tenant_id=p_tenant_id AND extra.attempt_id=p_attempt_id
         AND extra.currency=reservation.currency AND extra.source_ref=p_attempt_id::text
         AND extra.idempotency_key LIKE p_attempt_id::text||'.actual.'||reservation.currency||'.%'
         AND extra.sku <> 'usage_total' AND NOT (expected ? extra.sku)) THEN CONTINUE; END IF;
     evidence_reason := 'actual_usage_reconciled';
   END IF;
   IF evidence_amount IS NULL OR evidence_amount < 0 OR evidence_amount > 9223372036854775807 THEN CONTINUE; END IF;
   event_key := p_attempt_id::text||'.budget.reconcile.'||reservation.currency||'.'||evidence_digest;
   IF EXISTS (SELECT 1 FROM public.ai_budget_reservation_event e
      WHERE e.tenant_id=p_tenant_id AND e.reservation_id=reservation.id AND e.idempotency_key=event_key)
     THEN CONTINUE; END IF;
   INSERT INTO public.ai_budget_reservation_event (
     tenant_id,reservation_id,attempt_id,idempotency_key,lifecycle_state,liability_amount_micros,
     liability_quality,actual_amount_micros,cost_event_count,delivery_state,reason_code,observed_at
   ) VALUES (p_tenant_id,reservation.id,p_attempt_id,event_key,'settle',evidence_amount::bigint,
     'known',evidence_amount::bigint,evidence_count,'delivered',evidence_reason,p_observed_at);
   changed := changed+1;
 END LOOP;
 RETURN changed;
END;
$reconcile$;
ALTER FUNCTION public.app_reconcile_ai_budget_attempt_observe(uuid,uuid,timestamptz) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_reconcile_ai_budget_attempt_observe(uuid,uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_reconcile_ai_budget_attempt_observe(uuid,uuid,timestamptz) TO sara_app,service_role;
COMMENT ON FUNCTION public.app_reconcile_ai_budget_attempt_observe(uuid,uuid,timestamptz) IS
 'Tenant-scoped idempotent terminal budget settlement from exact full usage quantities or a single exact provider total; uncertainty is never released.';
