/**
 * Allows immutable owner-authorized operator activation decisions to reach
 * their declared live stage without a scorecard. Ordinary live rollouts remain
 * scorecard-gated; the exception requires the canonical audited evidence
 * envelope written by ToolBrokerRolloutService.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.tool_broker_capability_rollout_decision
  DROP CONSTRAINT IF EXISTS tool_broker_capability_rollout_scorecard_required_check;

ALTER TABLE public.tool_broker_capability_rollout_decision
  ADD CONSTRAINT tool_broker_capability_rollout_scorecard_required_check CHECK (
    decision = 'rejected'
    OR emergency_disabled
    OR to_stage IN ('disabled', 'shadow')
    OR scorecard_id IS NOT NULL
    OR (
      evidence_json ->> 'schema' = 'sara.toolbroker.rollout-decision-evidence.v1'
      AND evidence_json #>> '{transition,operator_activation_opt_in}' = 'true'
      AND evidence_json #>> '{transition,operator_activation_allowed}' = 'true'
      AND evidence_json #>> '{transition,operator_activation_scorecard_required}' = 'false'
      AND evidence_json #>> '{transition,target_scorecard_required}' = 'false'
      AND evidence_json #>> '{transition,legal_transition}' = 'true'
      AND evidence_json #>> '{transition,operator_activation_target_stage}' = to_stage
    )
  );
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.tool_broker_capability_rollout_decision
    WHERE decision = 'applied'
      AND NOT emergency_disabled
      AND to_stage IN ('canary', 'preferred', 'default')
      AND scorecard_id IS NULL
      AND evidence_json #>> '{transition,operator_activation_allowed}' = 'true'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Cannot roll back operator activation policy while immutable live operator decisions exist';
  END IF;
END
$$;

ALTER TABLE public.tool_broker_capability_rollout_decision
  DROP CONSTRAINT IF EXISTS tool_broker_capability_rollout_scorecard_required_check;

ALTER TABLE public.tool_broker_capability_rollout_decision
  ADD CONSTRAINT tool_broker_capability_rollout_scorecard_required_check CHECK (
    decision = 'rejected'
    OR emergency_disabled
    OR to_stage IN ('disabled', 'shadow')
    OR scorecard_id IS NOT NULL
  );
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
