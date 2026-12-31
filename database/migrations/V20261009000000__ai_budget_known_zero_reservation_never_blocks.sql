-- A call whose own reservation is known and costs 0 USD is never refused by the USD budget
-- (decided 2026-10-08 on finding F56; owner).
--
-- NOT strictly additive: this REPLACES THE BODY of the trigger function
-- public.assert_ai_budget_reservation_scope() (BEFORE INSERT on public.ai_budget_reservation).
-- Signature, owner (sara_migration_admin), security (invoker), search_path and ACL are unchanged;
-- CREATE OR REPLACE keeps them. No table, policy, grant or row is changed.
--
-- What changes in the body, and nothing else:
--   1. a row with estimate_quality = 'known' AND estimate_amount_micros = 0 gets
--      decision_would_block = false before it is stored;
--   2. the immutable-snapshot assertion expects exactly that: would_block is
--      (period known total > limit) AND NOT (this call is known and costs 0).
-- Period totals, utilization, warning, decision quality, the reservation event and every
-- non-zero, partial or unknown estimate are decided and asserted exactly as before.
--
-- Why the trigger and not the reserving function: public.app_reserve_ai_budget_observe computes
-- would_block from the period total, but it is owned by postgres and the migration role is not a
-- member of postgres, so a migration cannot replace it ("must be owner of function"; measured on
-- Demo 2026-10-08, same owner and body on the shared cluster). This trigger rejects any stored
-- decision that differs from its own formula, so it had to change in either case. With this
-- migration alone the STORED decision of a known-zero call is "admitted"; the value RETURNED by
-- the first, non-duplicate call of the reserving function is still computed from the period
-- total, and Core applies the same rule to that returned row. Replacing the reserving function
-- as well needs its owner and is not part of this migration.

SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE OR REPLACE FUNCTION public.assert_ai_budget_reservation_scope()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $assert_ai_budget_reservation_scope$
DECLARE
  selected_policy public.ai_budget_policy_version%ROWTYPE;
  selected_attempt public.ai_provider_attempt%ROWTYPE;
  expected_period_start TIMESTAMPTZ;
  expected_period_end TIMESTAMPTZ;
BEGIN
  SELECT * INTO selected_policy
  FROM public.ai_budget_policy_version
  WHERE id = NEW.policy_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'budget policy version is unavailable' USING ERRCODE = '23503';
  END IF;

  IF selected_policy.scope = 'tenant'
    AND selected_policy.tenant_id IS DISTINCT FROM NEW.tenant_id
  THEN
    RAISE EXCEPTION 'tenant budget policy belongs to another tenant' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO selected_attempt
  FROM public.ai_provider_attempt
  WHERE tenant_id = NEW.tenant_id AND id = NEW.attempt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'provider attempt is unavailable for reservation tenant'
      USING ERRCODE = '23503';
  END IF;

  IF selected_policy.budget_key IS DISTINCT FROM NEW.budget_key
    OR selected_policy.currency IS DISTINCT FROM NEW.currency
    OR selected_policy.mode IS DISTINCT FROM NEW.policy_mode
    OR selected_policy.period_kind IS DISTINCT FROM NEW.period_kind
    OR selected_policy.period_timezone IS DISTINCT FROM NEW.period_timezone
    OR NOT (
      selected_policy.effective_from <= selected_attempt.started_at
      AND selected_attempt.started_at < selected_policy.effective_until
    )
  THEN
    RAISE EXCEPTION 'reservation policy snapshot does not match the provider attempt'
      USING ERRCODE = '23514';
  END IF;

  IF selected_policy.period_kind = 'day' THEN
    expected_period_start := date_trunc('day', selected_attempt.started_at AT TIME ZONE 'UTC')
      AT TIME ZONE 'UTC';
    expected_period_end := expected_period_start + INTERVAL '1 day';
  ELSE
    expected_period_start := date_trunc('month', selected_attempt.started_at AT TIME ZONE 'UTC')
      AT TIME ZONE 'UTC';
    expected_period_end := expected_period_start + INTERVAL '1 month';
  END IF;

  IF NEW.period_start IS DISTINCT FROM expected_period_start
    OR NEW.period_end IS DISTINCT FROM expected_period_end
  THEN
    RAISE EXCEPTION 'reservation period is not the deterministic UTC policy period'
      USING ERRCODE = '23514';
  END IF;

  -- A reservation whose own estimate is known and costs nothing is never refused by the currency
  -- budget: it cannot move the period total. The decision is recorded as admitted here, whatever
  -- the reserving function computed from the period total; every other decision field, the
  -- period totals and all non-zero, partial and unknown estimates are untouched.
  IF NEW.estimate_quality = 'known' AND NEW.estimate_amount_micros = 0 THEN
    NEW.decision_would_block := false;
  END IF;

  IF NEW.decision_limit_micros IS DISTINCT FROM selected_policy.limit_micros
    OR NEW.decision_recorded_at IS DISTINCT FROM NEW.reserved_at
    OR NOT isfinite(NEW.decision_recorded_at)
    OR NEW.decision_utilization_bps IS DISTINCT FROM floor(
      NEW.decision_known_liability_micros * 10000
        / selected_policy.limit_micros::NUMERIC
    )
    OR NEW.decision_warning IS DISTINCT FROM (
      NEW.decision_known_liability_micros * 10000
        >= selected_policy.limit_micros::NUMERIC
          * selected_policy.warning_threshold_bps
    )
    OR NEW.decision_would_block IS DISTINCT FROM (
      NEW.decision_known_liability_micros > selected_policy.limit_micros::NUMERIC
      AND NOT (NEW.estimate_quality = 'known' AND NEW.estimate_amount_micros = 0)
    )
    OR NEW.decision_quality IS DISTINCT FROM (CASE
      WHEN NEW.decision_unknown_liability_count = 0 THEN 'complete'
      WHEN NEW.decision_known_liability_micros > 0 THEN 'partial'
      ELSE 'unknown'
    END)
  THEN
    RAISE EXCEPTION 'reservation decision is not the immutable policy snapshot'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$assert_ai_budget_reservation_scope$;
