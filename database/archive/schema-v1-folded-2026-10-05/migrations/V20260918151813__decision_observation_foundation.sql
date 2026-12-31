-- ACT-15/WS4a: decision observation capture foundation. Creates the `decision_observation`
-- relation that `KyselyDecisionObservationStore` (apps/core/src/services/DecisionObservationService.ts)
-- already types and writes through `captureBestEffort()`. Column shape, constraints, and grants are
-- carried over from `docs/agent0826/draft-sql/DRAFT_decision_observation_v1.sql` unchanged; that file
-- remains the authored design record. Column ground truth for a reviewer wanting the intended shape
-- independent of this file: `apps/core/src/services/decisionObservationSchemaReadiness.ts`
-- (`DECISION_OBSERVATION_REQUIRED_COLUMNS`).
--
-- Prediction columns (`predicted_choice`, `predicted_ranking`, `prediction_confidence`,
-- `decision_context_hash`, `prediction_model_version`, `predicted_at`, `surprise_score`) and their
-- freeze-trigger rules are included because the DRAFT already specifies them and removing them here
-- would just require re-adding them later, but no writer populates them yet: no `PredictionService`
-- or equivalent exists (ACT-16 scope, see the ACT-15 design plan).

-- Bounded-reference validator. Mirrors `boundedRefs()` in
-- `apps/core/src/services/DecisionObservationService.ts` (dedupe, <= 32 entries, each entry
-- trimmed, non-empty, <= 300 characters). The service already truncates to these bounds, so under
-- the merged writer this constraint can never fire; it exists so that a second writer, or a manual
-- backfill, cannot widen the corpus shape that WS4b will later retrieve over.
CREATE FUNCTION public.decision_observation_refs_valid_v1(value TEXT[])
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT cardinality(value) <= 32
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(value) AS ref
      WHERE ref IS NULL
        OR length(btrim(ref)) < 1
        OR length(ref) > 300
        OR ref <> btrim(ref)
    )
    AND cardinality(value) = (
      SELECT count(DISTINCT ref)
      FROM unnest(value) AS ref
    );
$$;

ALTER FUNCTION public.decision_observation_refs_valid_v1(TEXT[])
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.decision_observation_refs_valid_v1(TEXT[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decision_observation_refs_valid_v1(TEXT[])
  TO sara_app;

-- Options validator. `options_json` is the set of choices that were actually available at decision
-- time — a non-empty JSON array of strings. A CHECK constraint may not contain a subquery, so the
-- per-element test has to live behind an IMMUTABLE function; that restriction is why this exists as
-- a second function rather than inline SQL.
CREATE FUNCTION public.decision_observation_options_valid_v1(value JSONB)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_typeof(value) = 'array'
    AND jsonb_array_length(value) BETWEEN 1 AND 32
    AND octet_length(value::text) <= 8192
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(value) AS option(entry)
      WHERE jsonb_typeof(option.entry) <> 'string'
        OR length(option.entry #>> '{}') < 1
        OR length(option.entry #>> '{}') > 100
    );
$$;

ALTER FUNCTION public.decision_observation_options_valid_v1(JSONB)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.decision_observation_options_valid_v1(JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decision_observation_options_valid_v1(JSONB)
  TO sara_app;

CREATE TABLE public.decision_observation (
  decision_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL
    REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  decision_family TEXT NOT NULL,
  situation_json JSONB NOT NULL,
  options_json JSONB NOT NULL,
  actual_choice TEXT,
  explicit_rationale TEXT,
  source_refs TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
  object_refs TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
  predicted_choice TEXT,
  predicted_ranking TEXT[],
  prediction_confidence DOUBLE PRECISION,
  decision_context_hash TEXT,
  prediction_model_version TEXT,
  predicted_at TIMESTAMPTZ,
  surprise_score DOUBLE PRECISION,
  idempotency_key TEXT NOT NULL,
  capture_hash TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),

  -- Required by the merged writer: `.onConflict(conflict.columns(['tenant_id',
  -- 'idempotency_key']).doNothing())` at `DecisionObservationService.ts` infers its arbiter
  -- from a unique index on exactly these two columns, in this order. Renaming the constraint is
  -- safe; changing its column set or order silently breaks idempotent capture.
  CONSTRAINT uq_decision_observation_tenant_idempotency
    UNIQUE (tenant_id, idempotency_key),

  -- Closed v1 taxonomy, mirroring `decisionObservationFamilies` at
  -- `DecisionObservationService.ts`. Deliberately a TEXT column with `IN (...)` rather than a
  -- PostgreSQL enum, and deliberately not a VARCHAR: `pg_get_constraintdef` does not round-trip
  -- `CHECK (col IN (...))` on a VARCHAR column byte-exactly, which fails the restore proof's
  -- `catalog:constraints` dimension. On a TEXT column the same form is a deparse fixed point.
  CONSTRAINT decision_observation_family_check CHECK (
    decision_family IN ('approval', 'proposal_review', 'correction')
  ),

  CONSTRAINT decision_observation_identity_bounds_check CHECK (
    char_length(idempotency_key) BETWEEN 1 AND 300
    AND idempotency_key = btrim(idempotency_key)
    AND capture_hash ~ '^[a-f0-9]{64}$'
    AND schema_version >= 1
  ),

  -- `actual_choice` is bounded to 100 characters by `normalizedCapture()` and `explicit_rationale`
  -- to 2000 by `boundedRationale()` (both in `DecisionObservationService.ts`). Both are nullable
  -- here: `actual_choice` because the freeze rule requires a row to be able to exist with a
  -- prediction and no choice yet, `explicit_rationale` because a rationale is never inferred.
  CONSTRAINT decision_observation_choice_bounds_check CHECK (
    (actual_choice IS NULL OR char_length(actual_choice) BETWEEN 1 AND 100)
    AND (explicit_rationale IS NULL OR char_length(explicit_rationale) BETWEEN 1 AND 2000)
  ),

  CONSTRAINT decision_observation_refs_check CHECK (
    public.decision_observation_refs_valid_v1(source_refs)
    AND public.decision_observation_refs_valid_v1(object_refs)
    AND (predicted_ranking IS NULL OR public.decision_observation_refs_valid_v1(predicted_ranking))
  ),

  -- `situation_json` is the deterministic snapshot object; `options_json` is the list of choices
  -- that were actually available. The writer sends both through `CAST(... AS jsonb)`
  -- (`DecisionObservationService.ts`), so shape is not otherwise checked.
  CONSTRAINT decision_observation_payload_shape_check CHECK (
    jsonb_typeof(situation_json) = 'object'
    AND octet_length(situation_json::text) <= 65536
    AND public.decision_observation_options_valid_v1(options_json)
  ),

  -- `actual_choice`, when present, must be one of the options that were available. The service
  -- asserts this in TypeScript (`DecisionObservationService.ts`); asserting it in the relation is
  -- what makes the corpus trustworthy to WS4b without re-validating every row.
  CONSTRAINT decision_observation_choice_in_options_check CHECK (
    actual_choice IS NULL
    OR options_json ? actual_choice
  ),

  -- Prediction-block coherence. A prediction is a frozen artefact: whatever else it carries, it
  -- carries the moment it was frozen and the context hash it was frozen against, so that a later
  -- calibration can tell which model saw which situation.
  CONSTRAINT decision_observation_prediction_shape_check CHECK (
    (
      predicted_choice IS NULL
      AND predicted_ranking IS NULL
      AND prediction_confidence IS NULL
      AND prediction_model_version IS NULL
      AND decision_context_hash IS NULL
      AND predicted_at IS NULL
    )
    OR (
      predicted_at IS NOT NULL
      AND decision_context_hash IS NOT NULL
      AND prediction_model_version IS NOT NULL
      AND (predicted_choice IS NOT NULL OR predicted_ranking IS NOT NULL)
    )
  ),

  CONSTRAINT decision_observation_prediction_bounds_check CHECK (
    (
      prediction_confidence IS NULL
      OR (prediction_confidence >= 0.0 AND prediction_confidence <= 1.0)
    )
    AND (decision_context_hash IS NULL OR decision_context_hash ~ '^[a-f0-9]{64}$')
    AND (
      prediction_model_version IS NULL
      OR (
        char_length(prediction_model_version) BETWEEN 1 AND 128
        AND prediction_model_version ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
      )
    )
  ),

  -- Surprise is computed only where a frozen prediction exists. Without this the column would
  -- admit a surprise score over no prediction, which is a number with no referent.
  CONSTRAINT decision_observation_surprise_requires_prediction_check CHECK (
    surprise_score IS NULL
    OR (predicted_at IS NOT NULL AND actual_choice IS NOT NULL)
  )
);

ALTER TABLE public.decision_observation OWNER TO sara_migration_admin;

COMMENT ON TABLE public.decision_observation IS
  'WS4a deterministic decision evidence. Derived learning data, never canonical business state: '
  'nothing here may mutate a canonical object, a preference, or a policy.';
COMMENT ON COLUMN public.decision_observation.situation_json IS
  'Deterministic snapshot at decision time: action intent, object refs, risk, reversibility, '
  'channel. Never an inferred or model-produced field.';
COMMENT ON COLUMN public.decision_observation.object_refs IS
  'Business objects the decision was about, distinct from source_refs which identify the record '
  'the decision was made on. WS4b keys object-type similarity off this column.';
COMMENT ON COLUMN public.decision_observation.capture_hash IS
  'SHA-256 over the normalized capture. Lets an idempotency key collision be distinguished from a '
  'genuine retry of the same content.';
COMMENT ON COLUMN public.decision_observation.predicted_at IS
  'Freeze timestamp. Trigger-enforced: the prediction block may only be written while '
  'actual_choice IS NULL, and never changes afterwards.';

-- Idempotent capture and the read path in `DecisionObservationService.list()`, which filters
-- `tenant_id = ? AND actual_choice IS NOT NULL` and orders by `occurred_at DESC, decision_id DESC`.
-- The predicate is a plain NULL test, not a function call, so it is IMMUTABLE by construction.
CREATE INDEX idx_decision_observation_tenant_recent
  ON public.decision_observation (tenant_id, occurred_at DESC, decision_id DESC)
  WHERE actual_choice IS NOT NULL;

-- No family, risk, or object-type index is created here; a later WS4b migration adds them against a
-- measured corpus once one exists.

ALTER TABLE public.decision_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.decision_observation FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation
  ON public.decision_observation
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON TABLE public.decision_observation
  FROM PUBLIC, anon, authenticated, sara_app;
-- No DELETE grant. Evidence is append-and-freeze; a retention deletion is a later owner-ruled
-- operation, not something the application role can do incidentally.
GRANT SELECT, INSERT, UPDATE
  ON TABLE public.decision_observation
  TO sara_app, service_role;

-- Freeze rule: the prediction block is only ever written before actual_choice exists for that
-- decision_context_hash, and is immutable afterwards. No retroactive "I knew it." Enforced by
-- trigger (same style as the AU head fence), not by convention.
--
-- Four rules, and the reason each is a trigger rather than a CHECK:
--
--   1. INSERT with a known choice may carry no prediction. As a CHECK this would also apply to
--      UPDATEs and would forbid the one legitimate transition (predict, then record the choice),
--      because after that UPDATE both are non-null. It is only expressible per-operation.
--   2. Once actual_choice is set, the prediction block is frozen. Needs OLD.
--   3. A prediction column that is already non-null never changes. Needs OLD.
--   4. actual_choice, once set, never changes and never returns to NULL. Without this, rule 2 is
--      trivially defeated by clearing the choice, writing the prediction, and setting it back.
--
-- The capture block itself (identity, situation, options, refs, rationale, hash, schema version) is
-- immutable in full, following the `object_wiki_revision_guard_v1` pattern in
-- `database/forward/migrations/20260801010000_object_wiki_revision_v1.sql`. Only the eight columns
-- listed below may ever change after insert.
CREATE FUNCTION public.decision_observation_freeze_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  mutable_columns CONSTANT TEXT[] := ARRAY[
    'actual_choice',
    'predicted_choice',
    'predicted_ranking',
    'prediction_confidence',
    'decision_context_hash',
    'prediction_model_version',
    'predicted_at',
    'surprise_score'
  ];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.actual_choice IS NOT NULL
       AND (
         NEW.predicted_choice IS NOT NULL
         OR NEW.predicted_ranking IS NOT NULL
         OR NEW.prediction_confidence IS NOT NULL
         OR NEW.decision_context_hash IS NOT NULL
         OR NEW.prediction_model_version IS NOT NULL
         OR NEW.predicted_at IS NOT NULL
       ) THEN
      RAISE EXCEPTION
        'decision_observation prediction cannot be written for an already known choice'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - mutable_columns) IS DISTINCT FROM (to_jsonb(OLD) - mutable_columns) THEN
    RAISE EXCEPTION 'decision_observation captured evidence is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.actual_choice IS NOT NULL
     AND NEW.actual_choice IS DISTINCT FROM OLD.actual_choice THEN
    RAISE EXCEPTION 'decision_observation actual_choice is immutable once recorded'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.actual_choice IS NOT NULL
     AND ROW(
       NEW.predicted_choice,
       NEW.predicted_ranking,
       NEW.prediction_confidence,
       NEW.decision_context_hash,
       NEW.prediction_model_version,
       NEW.predicted_at
     ) IS DISTINCT FROM ROW(
       OLD.predicted_choice,
       OLD.predicted_ranking,
       OLD.prediction_confidence,
       OLD.decision_context_hash,
       OLD.prediction_model_version,
       OLD.predicted_at
     ) THEN
    RAISE EXCEPTION
      'decision_observation prediction is frozen once the actual choice is recorded'
      USING ERRCODE = '55000';
  END IF;

  IF (OLD.predicted_choice IS NOT NULL AND NEW.predicted_choice IS DISTINCT FROM OLD.predicted_choice)
     OR (OLD.predicted_ranking IS NOT NULL AND NEW.predicted_ranking IS DISTINCT FROM OLD.predicted_ranking)
     OR (OLD.prediction_confidence IS NOT NULL AND NEW.prediction_confidence IS DISTINCT FROM OLD.prediction_confidence)
     OR (OLD.decision_context_hash IS NOT NULL AND NEW.decision_context_hash IS DISTINCT FROM OLD.decision_context_hash)
     OR (OLD.prediction_model_version IS NOT NULL AND NEW.prediction_model_version IS DISTINCT FROM OLD.prediction_model_version)
     OR (OLD.predicted_at IS NOT NULL AND NEW.predicted_at IS DISTINCT FROM OLD.predicted_at) THEN
    RAISE EXCEPTION 'decision_observation prediction is immutable once written'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END
$$;

ALTER FUNCTION public.decision_observation_freeze_guard_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.decision_observation_freeze_guard_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TRIGGER decision_observation_freeze_guard_v1
BEFORE INSERT OR UPDATE ON public.decision_observation
FOR EACH ROW EXECUTE FUNCTION public.decision_observation_freeze_guard_v1();
