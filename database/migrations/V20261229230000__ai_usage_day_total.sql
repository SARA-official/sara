-- Finished day totals for the AI usage page. A closed UTC day is read from here; the open
-- day and every day with a change since its total was made are computed from the accounting rows.
-- A total is never trusted on age: the transaction that writes a late row also leaves a change row,
-- and a day with a change row is not read from its total until the total was made anew.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE TABLE public.ai_usage_day_total (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  day date NOT NULL,
  -- How finely the sums are split in time. The page shows days and months; only its hourly view needs hours.
  grain text NOT NULL CHECK (grain IN ('hour', 'day')),
  attempts jsonb NOT NULL,
  costs jsonb NOT NULL,
  reservations jsonb NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day, grain)
);
-- Append only and without a foreign key, so writers never wait for each other and a tenant can be deleted.
-- -infinity stands for a row whose attempt the writer may not see: every day of the tenant.
CREATE TABLE public.ai_usage_day_change (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  day date NOT NULL
);
CREATE INDEX ai_usage_day_change_day_idx ON public.ai_usage_day_change (tenant_id, day);

ALTER TABLE public.ai_usage_day_total OWNER TO sara_migration_admin;
ALTER TABLE public.ai_usage_day_change OWNER TO sara_migration_admin;
ALTER TABLE public.ai_usage_day_total ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_day_total FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_day_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_day_change FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_usage_day_total, public.ai_usage_day_change FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_usage_day_total TO sara_app;
GRANT SELECT, DELETE ON public.ai_usage_day_change TO sara_app;

CREATE POLICY ai_usage_day_total_select ON public.ai_usage_day_total FOR SELECT TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()) OR public.app_is_platform_admin());
CREATE POLICY ai_usage_day_total_insert ON public.ai_usage_day_total FOR INSERT TO sara_app
  WITH CHECK (tenant_id = (SELECT public.app_current_tenant_id()));
CREATE POLICY ai_usage_day_total_update ON public.ai_usage_day_total FOR UPDATE TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.app_current_tenant_id()));
CREATE POLICY ai_usage_day_total_delete ON public.ai_usage_day_total FOR DELETE TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()));
CREATE POLICY ai_usage_day_change_select ON public.ai_usage_day_change FOR SELECT TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()) OR public.app_is_platform_admin());
CREATE POLICY ai_usage_day_change_delete ON public.ai_usage_day_change FOR DELETE TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()));
-- Only the trigger below writes changes; it runs as the owner and takes the tenant from the row itself.
CREATE POLICY ai_usage_day_change_mark ON public.ai_usage_day_change FOR INSERT TO sara_migration_admin
  WITH CHECK (true);

-- One accounting row is one attempt's: the day is the UTC day on which that attempt started.
CREATE FUNCTION public.mark_ai_usage_day_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $mark$
DECLARE
  today date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  IF TG_TABLE_NAME = 'ai_provider_attempt' THEN
    INSERT INTO public.ai_usage_day_change (tenant_id, day)
    SELECT DISTINCT touched.tenant_id, (touched.started_at AT TIME ZONE 'UTC')::date
    FROM touched WHERE (touched.started_at AT TIME ZONE 'UTC')::date < today;
  ELSE
    INSERT INTO public.ai_usage_day_change (tenant_id, day)
    SELECT DISTINCT touched.tenant_id, COALESCE((attempt.started_at AT TIME ZONE 'UTC')::date, '-infinity')
    FROM touched LEFT JOIN public.ai_provider_attempt AS attempt ON attempt.id = touched.attempt_id
    WHERE COALESCE((attempt.started_at AT TIME ZONE 'UTC')::date, '-infinity') < today;
  END IF;
  RETURN NULL;
END $mark$;
ALTER FUNCTION public.mark_ai_usage_day_change() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.mark_ai_usage_day_change() FROM PUBLIC;

-- The four tables only grow: the application may only insert. A repair that deletes rows counts as well,
-- also one that runs with session_replication_role = replica, hence ENABLE ALWAYS.
DO $triggers$
DECLARE
  source text;
BEGIN
  FOREACH source IN ARRAY ARRAY['ai_provider_attempt', 'ai_provider_attempt_outcome', 'ai_usage_cost_event',
    'ai_budget_reservation_event'] LOOP
    EXECUTE format('CREATE TRIGGER ai_usage_day_change_added AFTER INSERT ON public.%I REFERENCING NEW TABLE AS touched
      FOR EACH STATEMENT EXECUTE FUNCTION public.mark_ai_usage_day_change()', source);
    EXECUTE format('CREATE TRIGGER ai_usage_day_change_removed AFTER DELETE ON public.%I REFERENCING OLD TABLE AS touched
      FOR EACH STATEMENT EXECUTE FUNCTION public.mark_ai_usage_day_change()', source);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER ai_usage_day_change_added', source);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER ai_usage_day_change_removed', source);
  END LOOP;
END $triggers$;

-- The one definition of the numbers, for the stored totals and for what is computed fresh.
-- Runs with the rights of the caller: row level security decides which tenant it can see.
CREATE FUNCTION public.ai_usage_rows_v1(p_tenant_id uuid, p_from timestamptz, p_to timestamptz, p_grain text)
RETURNS TABLE (attempts jsonb, costs jsonb, reservations jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, public
SET jit = off -- compiling this statement takes longer than running it for one day
AS $rows$
WITH attempt AS MATERIALIZED (
  SELECT source.id, source.started_at, date_trunc(p_grain, source.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS at,
    source.resolved_provider AS provider, source.resolved_model AS model, source.workload,
    source.protocol = 'provider_control_plane' AS control_plane,
    outcome.attempt_id IS NOT NULL AS ended, outcome.terminal_status, outcome.usage_quality,
    outcome.input_tokens, outcome.cached_input_tokens, outcome.cache_write_input_tokens, outcome.output_tokens,
    outcome.reasoning_tokens, outcome.total_tokens, outcome.audio_input_tokens, outcome.audio_output_tokens,
    CASE WHEN outcome.other_units ->> 'item_count' ~ '^[0-9]+$'
      THEN (outcome.other_units ->> 'item_count')::numeric END AS item_count
  FROM public.ai_provider_attempt AS source
  LEFT JOIN public.ai_provider_attempt_outcome AS outcome
    ON outcome.attempt_id = source.id AND outcome.tenant_id = source.tenant_id
  WHERE source.tenant_id = p_tenant_id AND source.started_at >= p_from AND source.started_at < p_to
), pot AS MATERIALIZED (
  SELECT reservation.attempt_id FROM attempt
  JOIN public.ai_budget_reservation AS reservation
    ON reservation.tenant_id = p_tenant_id AND reservation.attempt_id = attempt.id
  WHERE reservation.budget_key = 'ai-cost-test' GROUP BY reservation.attempt_id
), sku AS (
  -- One line per attempt and SKU; what counts is decided per line, as in ai_usage_cost_projection_v1.
  SELECT event.attempt_id, event.currency,
    count(*) FILTER (WHERE event_type = 'estimated') AS estimated_count,
    count(*) FILTER (WHERE event_type = 'provider_reported') AS reported_count,
    count(*) FILTER (WHERE event_type = 'reconciled') AS reconciled_count,
    count(*) FILTER (WHERE event_type = 'adjustment') AS adjustment_count,
    count(*) FILTER (WHERE event_type = 'unknown') AS unknown_count,
    COALESCE(sum(amount_micros) FILTER (WHERE event_type = 'estimated'), 0) AS estimated,
    COALESCE(sum(amount_micros) FILTER (WHERE event_type = 'provider_reported'), 0) AS reported,
    COALESCE(sum(amount_micros) FILTER (WHERE event_type = 'reconciled'), 0) AS reconciled,
    COALESCE(sum(amount_micros) FILTER (WHERE event_type = 'adjustment'), 0) AS adjustment
  FROM attempt JOIN public.ai_usage_cost_event AS event
    ON event.tenant_id = p_tenant_id AND event.attempt_id = attempt.id
  GROUP BY event.attempt_id, event.sku, event.unit, event.currency
), priced AS (
  SELECT sku.*, adjustment + CASE WHEN reconciled_count > 0 THEN reconciled
    WHEN reported_count > 0 THEN reported WHEN estimated_count > 0 THEN estimated END AS effective
  FROM sku
), cost AS MATERIALIZED (
  SELECT attempt_id, currency, sum(estimated_count) AS estimated_count, sum(reported_count) AS reported_count,
    sum(reconciled_count) AS reconciled_count, sum(adjustment_count) AS adjustment_count, sum(unknown_count) AS unknown_count,
    sum(estimated) AS estimated, sum(reported) AS reported, sum(reconciled) AS reconciled, sum(adjustment) AS adjustment,
    sum(effective) AS effective, bool_and(effective IS NOT NULL) AS priced,
    bool_and(effective IS NOT NULL AND unknown_count = 0) AS known
  FROM priced GROUP BY attempt_id, currency
), known AS MATERIALIZED (
  -- "usd": the token counter's rule, where an unknown event beside a price does not spoil the price.
  SELECT attempt_id, bool_and(known) AND bool_or(currency IS NOT NULL) AS cost_known,
    bool_and(known) FILTER (WHERE currency IS NULL) AS without_currency_known,
    sum(effective) FILTER (WHERE currency = 'USD' AND priced) AS usd
  FROM cost GROUP BY attempt_id
)
SELECT
  (SELECT COALESCE(jsonb_agg(line), '[]') FROM (
    SELECT at, provider, model, workload, pot.attempt_id IS NOT NULL AS test_pot, count(*) AS attempts,
      count(*) FILTER (WHERE terminal_status = 'succeeded') AS succeeded,
      count(*) FILTER (WHERE terminal_status = 'failed') AS failed,
      count(*) FILTER (WHERE terminal_status = 'timed_out') AS timed_out,
      count(*) FILTER (WHERE terminal_status = 'cancelled') AS cancelled,
      count(*) FILTER (WHERE terminal_status IS NULL OR terminal_status = 'unknown') AS terminal_unknown,
      count(*) FILTER (WHERE ended) AS terminal_known,
      count(*) FILTER (WHERE usage_quality <> 'unknown') AS usage_known,
      count(*) FILTER (WHERE known.cost_known) AS cost_known,
      sum(input_tokens)::text AS input, sum(cached_input_tokens)::text AS cached_input,
      sum(cache_write_input_tokens)::text AS cache_write_input, sum(output_tokens)::text AS output,
      sum(reasoning_tokens)::text AS reasoning, sum(total_tokens)::text AS total,
      sum(audio_input_tokens)::text AS audio_input, sum(audio_output_tokens)::text AS audio_output,
      sum(item_count)::text AS item_count,
      control_plane, min(started_at) AS first_started_at,
      count(*) FILTER (WHERE counted) AS counted,
      sum(input_tokens) FILTER (WHERE counted)::text AS counted_input,
      sum(cached_input_tokens) FILTER (WHERE counted)::text AS counted_cached_input,
      sum(output_tokens) FILTER (WHERE counted)::text AS counted_output,
      sum(reasoning_tokens) FILTER (WHERE counted)::text AS counted_reasoning,
      sum(COALESCE(total_tokens, input_tokens + output_tokens)) FILTER (WHERE counted)::text AS counted_total,
      count(known.usd) AS usd_known, sum(known.usd)::text AS usd
    FROM (SELECT *, input_tokens IS NOT NULL AND output_tokens IS NOT NULL AS counted FROM attempt) AS attempt
    LEFT JOIN pot ON pot.attempt_id = attempt.id
    LEFT JOIN known ON known.attempt_id = attempt.id
    GROUP BY at, provider, model, workload, test_pot, control_plane) AS line),
  (SELECT COALESCE(jsonb_agg(line), '[]') FROM (
    SELECT at, provider, model, workload, pot.attempt_id IS NOT NULL AS test_pot, cost.currency,
      -- With a currency chosen, cost without any currency still makes an attempt's cost unknown.
      count(*) FILTER (WHERE cost.known AND known.without_currency_known IS NOT FALSE) AS cost_known,
      sum(estimated)::text AS estimated, sum(reported)::text AS reported, sum(reconciled)::text AS reconciled,
      sum(adjustment)::text AS adjustment, sum(effective)::text AS effective,
      sum(estimated_count)::text AS estimated_count, sum(reported_count)::text AS reported_count,
      sum(reconciled_count)::text AS reconciled_count, sum(adjustment_count)::text AS adjustment_count,
      sum(unknown_count)::text AS unknown_count
    FROM cost JOIN attempt ON attempt.id = cost.attempt_id JOIN known ON known.attempt_id = cost.attempt_id
    LEFT JOIN pot ON pot.attempt_id = cost.attempt_id
    GROUP BY at, provider, model, workload, test_pot, cost.currency) AS line),
  (SELECT COALESCE(jsonb_agg(line), '[]') FROM (
    SELECT attempt.provider, attempt.model, attempt.workload, reservation.budget_key, reservation.currency,
      reservation.period_kind, reservation.period_timezone, reservation.period_start, reservation.period_end,
      reservation.policy_version_id, latest.lifecycle_state, latest.liability_quality, count(*) AS items,
      sum(latest.liability_amount_micros)::text AS liability
    FROM attempt
    JOIN public.ai_budget_reservation AS reservation
      ON reservation.tenant_id = p_tenant_id AND reservation.attempt_id = attempt.id
    CROSS JOIN LATERAL (
      SELECT event.lifecycle_state, event.liability_quality, event.liability_amount_micros
      FROM public.ai_budget_reservation_event AS event
      WHERE event.tenant_id = p_tenant_id AND event.reservation_id = reservation.id
      ORDER BY event.event_sequence DESC LIMIT 1) AS latest
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12) AS line)
$rows$;
ALTER FUNCTION public.ai_usage_rows_v1(uuid, timestamptz, timestamptz, text) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.ai_usage_rows_v1(uuid, timestamptz, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ai_usage_rows_v1(uuid, timestamptz, timestamptz, text) TO sara_app;
