-- A request-bound estimate is not measured provider usage. Keep the existing v2 reservation
-- authority, period locks, budget-pot selection and counter trigger; only quote text dimensions
-- separately and allow an explicitly partial terminal estimate when delivery/usage is unknown.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

-- Same immutable price dimensions/precedence as the canonical pricing service. Only the
-- aggregate price follows v2's exact selected row, because v2 remains the amount authority.
CREATE FUNCTION public.app_ai_budget_text_bound_quote(
 p_tenant_id uuid, p_attempt_id uuid, p_currency text,
 p_input_bound bigint, p_output_bound bigint
) RETURNS TABLE(quantity bigint, amount_micros bigint, price_version_id uuid)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $quote$
DECLARE
 attempt public.ai_provider_attempt%ROWTYPE;
 price public.ai_pricing_version%ROWTYPE;
 sku_name text;
 input_rate numeric; input_unit numeric;
 output_rate numeric; output_unit numeric;
 total_rate numeric; total_unit numeric; total_price uuid;
 numerator numeric; denominator numeric; converted numeric;
 scoped_count integer; conditioned_count integer;
BEGIN
 IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
   RAISE EXCEPTION 'active tenant context does not authorize budget quote' USING ERRCODE='42501';
 END IF;
 IF p_input_bound IS NULL OR p_output_bound IS NULL OR p_input_bound < 0 OR p_output_bound < 0
   OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
   RAISE EXCEPTION 'invalid text budget bounds' USING ERRCODE='22023';
 END IF;
 SELECT a.* INTO attempt FROM public.ai_provider_attempt a
 WHERE a.tenant_id=p_tenant_id AND a.id=p_attempt_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'budget quote attempt unavailable' USING ERRCODE='23503'; END IF;
 FOREACH sku_name IN ARRAY ARRAY['input_tokens','output_tokens','usage_total'] LOOP
   price := NULL;
   IF sku_name='usage_total' THEN
     SELECT p.* INTO price FROM public.ai_pricing_version p
     WHERE p.resolved_provider=attempt.resolved_provider AND p.exact_model=attempt.resolved_model
       AND p.protocol=attempt.protocol AND p.sku=sku_name AND p.unit='token' AND p.currency=p_currency
       AND p.effective_from<=attempt.started_at AND attempt.started_at<p.effective_until
       AND (p.scope='platform' OR (p.scope='tenant' AND p.tenant_id=p_tenant_id))
       AND (p.credential_alias IS NULL OR p.credential_alias=attempt.credential_id)
     ORDER BY CASE WHEN p.scope='tenant' AND p.credential_alias=attempt.credential_id THEN 4
       WHEN p.scope='tenant' AND p.credential_alias IS NULL THEN 3
       WHEN p.scope='platform' AND p.credential_alias=attempt.credential_id THEN 2 ELSE 1 END DESC,p.id
     LIMIT 1;
   ELSE
     WITH candidates AS (
       SELECT p.*,CASE WHEN p.scope='tenant' AND p.credential_alias=attempt.credential_id THEN 4
         WHEN p.scope='tenant' AND p.credential_alias IS NULL THEN 3
         WHEN p.scope='platform' AND p.credential_alias=attempt.credential_id THEN 2 ELSE 1 END AS rank
       FROM public.ai_pricing_version p
       WHERE p.resolved_provider=attempt.resolved_provider AND p.exact_model=attempt.resolved_model
         AND p.protocol=attempt.protocol AND p.sku=sku_name AND p.unit='token' AND p.currency=p_currency
         AND p.effective_from<=attempt.started_at AND attempt.started_at<p.effective_until
         AND (p.scope='platform' OR (p.scope='tenant' AND p.tenant_id=p_tenant_id))
         AND (p.credential_alias IS NULL OR p.credential_alias=attempt.credential_id)
     ), scoped AS (SELECT c.* FROM candidates c WHERE c.rank=(SELECT max(c2.rank) FROM candidates c2))
     SELECT count(*)::integer,count(*) FILTER(WHERE prompt_tokens_min IS NOT NULL OR prompt_tokens_max IS NOT NULL)::integer
       INTO scoped_count,conditioned_count FROM scoped;
     IF scoped_count=0 OR (conditioned_count=0 AND scoped_count<>1) THEN RETURN; END IF;
     WITH candidates AS (
       SELECT p.*,CASE WHEN p.scope='tenant' AND p.credential_alias=attempt.credential_id THEN 4
         WHEN p.scope='tenant' AND p.credential_alias IS NULL THEN 3
         WHEN p.scope='platform' AND p.credential_alias=attempt.credential_id THEN 2 ELSE 1 END AS rank
       FROM public.ai_pricing_version p
       WHERE p.resolved_provider=attempt.resolved_provider AND p.exact_model=attempt.resolved_model
         AND p.protocol=attempt.protocol AND p.sku=sku_name AND p.unit='token' AND p.currency=p_currency
         AND p.effective_from<=attempt.started_at AND attempt.started_at<p.effective_until
         AND (p.scope='platform' OR (p.scope='tenant' AND p.tenant_id=p_tenant_id))
         AND (p.credential_alias IS NULL OR p.credential_alias=attempt.credential_id)
     ) SELECT base.* INTO price FROM candidates p
       JOIN public.ai_pricing_version base ON base.id=p.id
       WHERE p.rank=(SELECT max(c.rank) FROM candidates c)
         AND (conditioned_count=0 OR ((p.prompt_tokens_min IS NOT NULL OR p.prompt_tokens_max IS NOT NULL)
           AND (p.prompt_tokens_min IS NULL OR p.prompt_tokens_min<=p_input_bound)))
       ORDER BY p.rate_micros::numeric/p.unit_quantity DESC,p.id LIMIT 1;
   END IF;
   IF price.id IS NULL THEN RETURN; END IF;
   IF sku_name='input_tokens' THEN input_rate:=price.rate_micros; input_unit:=price.unit_quantity;
   ELSIF sku_name='output_tokens' THEN output_rate:=price.rate_micros; output_unit:=price.unit_quantity;
   ELSE total_rate:=price.rate_micros; total_unit:=price.unit_quantity; total_price:=price.id;
   END IF;
 END LOOP;
 -- Match the canonical actual-cost recorder's half-up rounding PER component. Rounding only
 -- their combined fraction could under-reserve one micro when both components round upward.
 numerator:=floor((p_input_bound::numeric*input_rate*2+input_unit)/(input_unit*2))
   +floor((p_output_bound::numeric*output_rate*2+output_unit)/(output_unit*2));
 denominator:=1;
 IF total_rate=0 THEN
   IF numerator<>0 THEN RAISE EXCEPTION 'aggregate zero price contradicts component price' USING ERRCODE='23514'; END IF;
   converted:=0;
 ELSE converted:=ceil(numerator*total_unit/(denominator*total_rate));
 END IF;
 IF converted<0 OR converted>9223372036854775807 THEN RETURN; END IF;
 quantity:=converted::bigint;
 amount_micros:=floor((total_rate*converted*2+total_unit)/(total_unit*2))::bigint;
 price_version_id:=total_price;
 RETURN NEXT;
END;
$quote$;
ALTER FUNCTION public.app_ai_budget_text_bound_quote(uuid,uuid,text,bigint,bigint) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_ai_budget_text_bound_quote(uuid,uuid,text,bigint,bigint) FROM PUBLIC;

CREATE FUNCTION public.app_reserve_ai_budget_text_v3(
 p_tenant_id uuid,p_attempt_id uuid,p_idempotency_key text,p_input_bound bigint,p_output_bound bigint,
 p_estimate_complete boolean,p_reserved_at timestamptz
) RETURNS TABLE(reservation_id uuid,policy_version_id uuid,budget_key text,currency text,policy_mode text,
 period_start timestamptz,period_end timestamptz,estimate_amount_micros bigint,estimate_quality text,
 limit_micros bigint,current_known_liability_micros numeric,current_unknown_liability_count bigint,
 utilization_bps numeric,warning boolean,would_block boolean,decision_quality text,duplicate boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $reserve$
DECLARE
 attempt public.ai_provider_attempt%ROWTYPE;
 selected_currency text;
 quote record;
 normalized_quantity numeric:=0;
 currency_count integer:=0;
 all_quoted boolean:=true;
 original_quantity numeric;
 delegated_key text;
 expected_output_bound bigint;
 expected_complete boolean;
BEGIN
 IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
   RAISE EXCEPTION 'active tenant context does not authorize text reservation' USING ERRCODE='42501';
 END IF;
 IF p_input_bound IS NULL OR p_output_bound IS NULL OR p_input_bound<0 OR p_output_bound<0
   OR p_estimate_complete IS NULL THEN
   RAISE EXCEPTION 'invalid text reservation bounds' USING ERRCODE='22023';
 END IF;
 original_quantity:=p_input_bound::numeric+p_output_bound::numeric;
 IF original_quantity>9223372036854775807 THEN RAISE EXCEPTION 'text reservation bound overflow' USING ERRCODE='22003'; END IF;
 SELECT a.* INTO attempt FROM public.ai_provider_attempt a
 WHERE a.tenant_id=p_tenant_id AND a.id=p_attempt_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'text reservation attempt unavailable' USING ERRCODE='23503'; END IF;
 expected_complete:=attempt.request_max_output_tokens IS NOT NULL AND attempt.request_max_output_tokens<=64000;
 expected_output_bound:=CASE WHEN expected_complete THEN attempt.request_max_output_tokens ELSE 32000 END;
 IF p_output_bound IS DISTINCT FROM expected_output_bound OR p_estimate_complete IS DISTINCT FROM expected_complete THEN
   RAISE EXCEPTION 'text reservation output bound does not match durable request limit' USING ERRCODE='23514';
 END IF;
 FOR selected_currency IN SELECT DISTINCT p.currency FROM public.ai_budget_policy_version p
   WHERE p.effective_from<=attempt.started_at AND attempt.started_at<p.effective_until
     AND (p.scope='platform' OR (p.scope='tenant' AND p.tenant_id=p_tenant_id)) ORDER BY p.currency
 LOOP
   currency_count:=currency_count+1;
   SELECT q.* INTO quote FROM public.app_ai_budget_text_bound_quote(
     p_tenant_id,p_attempt_id,selected_currency,p_input_bound,p_output_bound) q;
   IF NOT FOUND THEN all_quoted:=false; EXIT; END IF;
   normalized_quantity:=greatest(normalized_quantity,quote.quantity::numeric);
 END LOOP;
 IF all_quoted AND currency_count>0 THEN
   IF p_idempotency_key IS NULL OR char_length(p_idempotency_key)>186 THEN
     RAISE EXCEPTION 'text reservation idempotency key unavailable or too long' USING ERRCODE='22023';
   END IF;
   delegated_key:=p_idempotency_key||'.text_bound.v1';
 ELSE
   normalized_quantity:=original_quantity;
   delegated_key:=p_idempotency_key;
 END IF;
 -- Equivalent aggregate-token units price uncached input and output separately, but retain
 -- precisely v2's counter, locks, durable decision, policies and test-pot classification.
 RETURN QUERY SELECT * FROM public.app_reserve_ai_budget_v2(p_tenant_id,p_attempt_id,delegated_key,
   'usage_total','token',normalized_quantity::bigint,p_estimate_complete,p_reserved_at);
END;
$reserve$;
ALTER FUNCTION public.app_reserve_ai_budget_text_v3(uuid,uuid,text,bigint,bigint,boolean,timestamptz) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_reserve_ai_budget_text_v3(uuid,uuid,text,bigint,bigint,boolean,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_reserve_ai_budget_text_v3(uuid,uuid,text,bigint,bigint,boolean,timestamptz) TO sara_app,service_role;

-- The existing actual/delivered branch is unchanged. A request-bound settlement is explicitly
-- partial, has no actual amount, and still says delivery_unknown; it must never masquerade as usage.
ALTER TABLE public.ai_budget_reservation_event DROP CONSTRAINT ai_budget_reservation_event_state_check;
ALTER TABLE public.ai_budget_reservation_event ADD CONSTRAINT ai_budget_reservation_event_state_check CHECK (
 ((lifecycle_state='reserve') AND actual_amount_micros IS NULL AND cost_event_count=0 AND delivery_state='not_sent')
 OR ((lifecycle_state='settle') AND actual_amount_micros IS NOT NULL AND liability_amount_micros=actual_amount_micros
   AND liability_quality='known' AND cost_event_count>0 AND delivery_state='delivered')
 OR ((lifecycle_state='release') AND liability_amount_micros=0 AND liability_quality='known'
   AND actual_amount_micros IS NULL AND cost_event_count=0 AND delivery_state='not_delivered')
 OR ((lifecycle_state IN ('expire','unknown-liability')) AND actual_amount_micros IS NULL AND cost_event_count=0
   AND delivery_state='delivery_unknown' AND liability_quality IN ('partial','unknown'))
 OR ((lifecycle_state='settle') AND reason_code='request_bound_estimated' AND actual_amount_micros IS NULL
   AND liability_amount_micros IS NOT NULL AND liability_quality='partial' AND cost_event_count=1
   AND delivery_state='delivery_unknown')
) NOT VALID;
-- Historical rows are validated in the next Flyway migration, outside this short DDL transaction.
CREATE POLICY ai_usage_cost_event_request_bound_insert_v1 ON public.ai_usage_cost_event
 FOR INSERT TO sara_migration_admin WITH CHECK(tenant_id=public.app_current_tenant_id()
   AND ((event_type='estimated' AND reason_code='request_bound_estimated')
     OR (event_type='adjustment' AND reason_code IN ('request_bound_superseded_by_usage',
       'provider_total_supersedes_estimated_usage','request_bound_offset_superseded_by_total'))));
CREATE POLICY ai_budget_request_bound_settle_insert_v1 ON public.ai_budget_reservation_event
 FOR INSERT TO sara_migration_admin WITH CHECK(tenant_id=public.app_current_tenant_id()
   AND lifecycle_state='settle' AND reason_code='request_bound_estimated' AND actual_amount_micros IS NULL
   AND liability_quality='partial' AND delivery_state='delivery_unknown' AND cost_event_count=1);

CREATE FUNCTION public.app_settle_ai_budget_request_bound_observe(
 p_tenant_id uuid,p_attempt_id uuid,p_currency text,p_observed_at timestamptz
) RETURNS TABLE(reservation_id uuid,policy_version_id uuid,currency text,lifecycle_state text,
 liability_amount_micros bigint,liability_quality text,duplicate boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $bound$
DECLARE
 attempt public.ai_provider_attempt%ROWTYPE;
 outcome public.ai_provider_attempt_outcome%ROWTYPE;
 reservation public.ai_budget_reservation%ROWTYPE;
 latest public.ai_budget_reservation_event%ROWTYPE;
 bound_cost public.ai_usage_cost_event%ROWTYPE;
 price public.ai_pricing_version%ROWTYPE;
 output_bound bigint; input_bound bigint;
 chosen_quantity bigint; chosen_amount bigint; chosen_price uuid;
 quoted record;
 bound_key text;
 event_key text;
BEGIN
 IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
   RAISE EXCEPTION 'active tenant context does not authorize bounded settlement' USING ERRCODE='42501';
 END IF;
 IF p_observed_at IS NULL OR NOT isfinite(p_observed_at) OR (p_currency IS NOT NULL AND p_currency !~ '^[A-Z]{3}$') THEN
   RAISE EXCEPTION 'invalid bounded settlement timestamp or currency' USING ERRCODE='22023';
 END IF;
 SELECT a.* INTO attempt FROM public.ai_provider_attempt a
 WHERE a.tenant_id=p_tenant_id AND a.id=p_attempt_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'bounded settlement attempt unavailable' USING ERRCODE='23503'; END IF;
 SELECT o.* INTO outcome FROM public.ai_provider_attempt_outcome o
 WHERE o.tenant_id=p_tenant_id AND o.attempt_id=p_attempt_id;
 IF NOT FOUND THEN RETURN; END IF;
 -- A known no-delivery proof is released by its existing owner, never charged a bound here.
 IF outcome.error_code IN ('PROVIDER_TRANSPORT_NOT_STARTED','PROVIDER_CANCELLED_BEFORE_TRANSPORT',
   'PROVIDER_CAPACITY_REJECTED_NO_USAGE') THEN RETURN; END IF;
 -- Actual dimensions and imported billing are stronger; do not replace or double-book them.
 IF outcome.input_tokens IS NOT NULL AND outcome.output_tokens IS NOT NULL AND outcome.usage_quality<>'unknown'
   THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.ai_usage_cost_event c WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id
   AND (p_currency IS NULL OR c.currency=p_currency) AND c.amount_micros IS NOT NULL
   AND (c.event_type IN ('provider_reported','reconciled') OR
     (c.event_type='estimated' AND c.idempotency_key LIKE p_attempt_id::text||'.actual.%' AND c.sku<>'usage_total')))
   THEN RETURN; END IF;

 FOR reservation IN SELECT r.* FROM public.ai_budget_reservation r
   WHERE r.tenant_id=p_tenant_id AND r.attempt_id=p_attempt_id
     AND (p_currency IS NULL OR r.currency=p_currency)
   ORDER BY r.budget_key,r.currency,r.period_kind,r.period_timezone,r.period_start,r.id
 LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id::text||':'||reservation.budget_key||':'
     ||reservation.currency||':'||reservation.period_kind||':'||reservation.period_timezone||':'
     ||EXTRACT(EPOCH FROM reservation.period_start)::bigint::text,0));
   SELECT e.* INTO latest FROM public.ai_budget_reservation_event e
   WHERE e.tenant_id=p_tenant_id AND e.reservation_id=reservation.id ORDER BY e.event_sequence DESC LIMIT 1;
   IF NOT FOUND OR latest.lifecycle_state IN ('settle','release') THEN CONTINUE; END IF;
   IF reservation.estimate_quantity IS NULL OR reservation.estimate_amount_micros IS NULL
     OR reservation.estimate_price_version_id IS NULL OR reservation.estimate_sku<>'usage_total'
     OR reservation.estimate_unit<>'token' THEN CONTINUE; END IF;
   chosen_quantity:=reservation.estimate_quantity;
   chosen_amount:=reservation.estimate_amount_micros;
   chosen_price:=reservation.estimate_price_version_id;
   -- Old aggregate quantities were input bytes + output allowance. New quantities are already
   -- native-price-weighted aggregate equivalents, marked by the reservation key's version tag.
   IF reservation.idempotency_key NOT LIKE '%.text_bound.v1' AND attempt.protocol<>'typesafe_systemone' THEN
     output_bound:=CASE WHEN attempt.request_max_output_tokens IS NOT NULL
       AND attempt.request_max_output_tokens<=64000 THEN attempt.request_max_output_tokens ELSE 32000 END;
     IF reservation.estimate_quantity>=output_bound THEN
       input_bound:=reservation.estimate_quantity-output_bound;
       SELECT q.* INTO quoted FROM public.app_ai_budget_text_bound_quote(
         p_tenant_id,p_attempt_id,reservation.currency,input_bound,output_bound) q;
       IF FOUND THEN chosen_quantity:=quoted.quantity; chosen_amount:=quoted.amount_micros;
         chosen_price:=quoted.price_version_id; END IF;
     END IF;
   END IF;
   SELECT p.* INTO price FROM public.ai_pricing_version p WHERE p.id=chosen_price
     AND p.resolved_provider=attempt.resolved_provider AND p.exact_model=attempt.resolved_model
     AND p.protocol=attempt.protocol AND p.sku='usage_total' AND p.unit='token' AND p.currency=reservation.currency
     AND p.effective_from<=attempt.started_at AND attempt.started_at<p.effective_until
     AND (p.scope='platform' OR (p.scope='tenant' AND p.tenant_id=p_tenant_id))
     AND (p.credential_alias IS NULL OR p.credential_alias=attempt.credential_id);
   IF NOT FOUND OR chosen_amount IS DISTINCT FROM floor(
     (price.rate_micros::numeric*chosen_quantity::numeric*2+price.unit_quantity::numeric)/(price.unit_quantity::numeric*2))::bigint
     THEN CONTINUE; END IF;
   bound_key:=p_attempt_id::text||'.bound.'||reservation.currency||'.usage_total';
   SELECT c.* INTO bound_cost FROM public.ai_usage_cost_event c
     WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.idempotency_key=bound_key;
   IF NOT FOUND THEN
     INSERT INTO public.ai_usage_cost_event(tenant_id,attempt_id,idempotency_key,event_type,sku,unit,
       quantity,amount_micros,currency,price_version_id,related_cost_event_id,reason_code,calculation_version,
       source_ref,occurred_at,created_at)
     VALUES(p_tenant_id,p_attempt_id,bound_key,'estimated','usage_total','token',chosen_quantity,chosen_amount,
       reservation.currency,chosen_price,NULL,'request_bound_estimated','request-bound-estimate-v1',
       p_attempt_id::text,attempt.started_at,p_observed_at) RETURNING * INTO bound_cost;
   ELSIF bound_cost.event_type<>'estimated' OR bound_cost.reason_code<>'request_bound_estimated'
     OR bound_cost.amount_micros IS DISTINCT FROM chosen_amount OR bound_cost.quantity IS DISTINCT FROM chosen_quantity
     OR bound_cost.price_version_id IS DISTINCT FROM chosen_price THEN
     RAISE EXCEPTION 'request bound cost idempotency conflict' USING ERRCODE='23514';
   END IF;
   event_key:=p_attempt_id::text||'.budget.bound.'||reservation.currency;
   INSERT INTO public.ai_budget_reservation_event(tenant_id,reservation_id,attempt_id,idempotency_key,
     lifecycle_state,liability_amount_micros,liability_quality,actual_amount_micros,cost_event_count,
     delivery_state,reason_code,observed_at)
   VALUES(p_tenant_id,reservation.id,p_attempt_id,event_key,'settle',chosen_amount,'partial',NULL,1,
     'delivery_unknown','request_bound_estimated',p_observed_at);
   reservation_id:=reservation.id; policy_version_id:=reservation.policy_version_id; currency:=reservation.currency;
   lifecycle_state:='settle'; liability_amount_micros:=chosen_amount; liability_quality:='partial';duplicate:=false;
   RETURN NEXT;
 END LOOP;
END;
$bound$;
ALTER FUNCTION public.app_settle_ai_budget_request_bound_observe(uuid,uuid,text,timestamptz) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_settle_ai_budget_request_bound_observe(uuid,uuid,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_settle_ai_budget_request_bound_observe(uuid,uuid,text,timestamptz) TO sara_app,service_role;

-- Exact usage or provider billing can replace a provisional bound without making it actual.
CREATE OR REPLACE FUNCTION public.app_reconcile_ai_budget_attempt_observe(
 p_tenant_id uuid, p_attempt_id uuid, p_observed_at timestamptz
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $reconcile$
DECLARE
 attempt public.ai_provider_attempt%ROWTYPE;
 outcome public.ai_provider_attempt_outcome%ROWTYPE;
 bound_cost public.ai_usage_cost_event%ROWTYPE;
 adjustment public.ai_usage_cost_event%ROWTYPE;
 bound_offset public.ai_usage_cost_event%ROWTYPE;
 adjustment_key text;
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
     IF (latest.lifecycle_state='settle' AND latest.reason_code<>'request_bound_estimated')
       OR expected IS NULL THEN CONTINUE; END IF;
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
   -- A provisional usage_total estimate must not be added to the stronger actual component
   -- costs. Append its explicit offset; immutable original estimate and provenance remain visible.
   -- A provider-reported usage_total already wins within that same SKU in the cost projection.
   IF evidence_reason='actual_usage_reconciled' THEN
     FOR bound_cost IN SELECT c.* FROM public.ai_usage_cost_event c
       WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.currency=reservation.currency
         AND c.event_type='estimated' AND c.reason_code='request_bound_estimated'
         AND c.idempotency_key=p_attempt_id::text||'.bound.'||reservation.currency||'.usage_total'
     LOOP
       adjustment_key:=p_attempt_id::text||'.bound.adjust.'||reservation.currency;
       SELECT c.* INTO adjustment FROM public.ai_usage_cost_event c
         WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.idempotency_key=adjustment_key;
       IF NOT FOUND THEN
         INSERT INTO public.ai_usage_cost_event(tenant_id,attempt_id,idempotency_key,event_type,sku,unit,
           quantity,amount_micros,currency,price_version_id,related_cost_event_id,reason_code,
           calculation_version,source_ref,occurred_at,created_at)
         VALUES(p_tenant_id,p_attempt_id,adjustment_key,'adjustment','usage_total','token',NULL,
           -bound_cost.amount_micros,reservation.currency,NULL,bound_cost.id,
           'request_bound_superseded_by_usage','request-bound-estimate-v1',p_attempt_id::text,
           attempt.started_at,p_observed_at);
       ELSIF adjustment.event_type<>'adjustment' OR adjustment.reason_code<>'request_bound_superseded_by_usage'
         OR adjustment.amount_micros IS DISTINCT FROM -bound_cost.amount_micros
         OR adjustment.related_cost_event_id IS DISTINCT FROM bound_cost.id THEN
         RAISE EXCEPTION 'request bound offset idempotency conflict' USING ERRCODE='23514';
       END IF;
     END LOOP;
   ELSE
     -- A full provider total supersedes prior estimated component costs. Their separate SKUs
     -- would otherwise remain additive in the canonical per-SKU effective-cost projection.
     FOR bound_cost IN SELECT c.* FROM public.ai_usage_cost_event c
       WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.currency=reservation.currency
         AND c.event_type='estimated' AND c.sku<>'usage_total' AND c.amount_micros IS NOT NULL
         AND c.source_ref=p_attempt_id::text
         AND c.idempotency_key=p_attempt_id::text||'.actual.'||reservation.currency||'.'||c.sku
     LOOP
       adjustment_key:=p_attempt_id::text||'.provider_total.offset.'||reservation.currency||'.'||bound_cost.sku;
       SELECT c.* INTO adjustment FROM public.ai_usage_cost_event c
         WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.idempotency_key=adjustment_key;
       IF NOT FOUND THEN
         INSERT INTO public.ai_usage_cost_event(tenant_id,attempt_id,idempotency_key,event_type,sku,unit,
           quantity,amount_micros,currency,price_version_id,related_cost_event_id,reason_code,
           calculation_version,source_ref,occurred_at,created_at)
         VALUES(p_tenant_id,p_attempt_id,adjustment_key,'adjustment',bound_cost.sku,bound_cost.unit,NULL,
           -bound_cost.amount_micros,reservation.currency,NULL,bound_cost.id,
           'provider_total_supersedes_estimated_usage','request-bound-estimate-v1',p_attempt_id::text,
           attempt.started_at,p_observed_at);
       ELSIF adjustment.event_type<>'adjustment' OR adjustment.reason_code<>'provider_total_supersedes_estimated_usage'
         OR adjustment.amount_micros IS DISTINCT FROM -bound_cost.amount_micros
         OR adjustment.related_cost_event_id IS DISTINCT FROM bound_cost.id THEN
         RAISE EXCEPTION 'provider total component offset idempotency conflict' USING ERRCODE='23514';
       END IF;
     END LOOP;
     -- If actual components had replaced a bound before the bill arrived, undo that bound's
     -- offset. Provider-reported usage_total now wins over the original estimated usage_total;
     -- retaining its old negative adjustment would incorrectly subtract the bound twice.
     SELECT c.* INTO bound_offset FROM public.ai_usage_cost_event c
       JOIN public.ai_usage_cost_event b ON b.tenant_id=c.tenant_id AND b.id=c.related_cost_event_id
       WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.currency=reservation.currency
         AND c.event_type='adjustment' AND c.reason_code='request_bound_superseded_by_usage'
         AND c.idempotency_key=p_attempt_id::text||'.bound.adjust.'||reservation.currency
         AND b.attempt_id=p_attempt_id AND b.currency=reservation.currency
         AND b.event_type='estimated' AND b.reason_code='request_bound_estimated'
         AND c.amount_micros=-b.amount_micros;
     IF FOUND THEN
       adjustment_key:=p_attempt_id::text||'.bound.adjust.restore.'||reservation.currency;
       SELECT c.* INTO adjustment FROM public.ai_usage_cost_event c
         WHERE c.tenant_id=p_tenant_id AND c.attempt_id=p_attempt_id AND c.idempotency_key=adjustment_key;
       IF NOT FOUND THEN
         INSERT INTO public.ai_usage_cost_event(tenant_id,attempt_id,idempotency_key,event_type,sku,unit,
           quantity,amount_micros,currency,price_version_id,related_cost_event_id,reason_code,
           calculation_version,source_ref,occurred_at,created_at)
         VALUES(p_tenant_id,p_attempt_id,adjustment_key,'adjustment','usage_total','token',NULL,
           -bound_offset.amount_micros,reservation.currency,NULL,bound_offset.id,
           'request_bound_offset_superseded_by_total','request-bound-estimate-v1',p_attempt_id::text,
           attempt.started_at,p_observed_at);
       ELSIF adjustment.event_type<>'adjustment' OR adjustment.reason_code<>'request_bound_offset_superseded_by_total'
         OR adjustment.amount_micros IS DISTINCT FROM -bound_offset.amount_micros
         OR adjustment.related_cost_event_id IS DISTINCT FROM bound_offset.id THEN
         RAISE EXCEPTION 'provider total bound offset reversal conflict' USING ERRCODE='23514';
       END IF;
     END IF;
   END IF;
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

COMMENT ON FUNCTION public.app_ai_budget_text_bound_quote(uuid,uuid,text,bigint,bigint) IS
 'Native uncached-input/output price quote expressed as aggregate-token equivalent estimate units; never provider token usage.';
COMMENT ON FUNCTION public.app_reserve_ai_budget_text_v3(uuid,uuid,text,bigint,bigint,boolean,timestamptz) IS
 'Delegates native-price-weighted text bounds to the unchanged v2 reservation and budget-pot authority; missing component prices retain its conservative path.';
COMMENT ON FUNCTION public.app_settle_ai_budget_request_bound_observe(uuid,uuid,text,timestamptz) IS
 'Terminal request-bound estimated settlement only: partial liability, delivery_unknown and NULL actual amount; actual usage/billing remains stronger.';
