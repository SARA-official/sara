SET LOCAL lock_timeout = '2s';

-- (decided 2026-12-30): the workspaces already in use get the same right as new ones, to withdraw
-- and restore their own statements. The rows are those of release_own_statement_withdrawal_v1.
--
-- In use means: the workspace has at least one runtime profile. SARA writes them on the first use of a
-- model, so the selection depends on the data at the time this runs. Demo, 2026-12-30: 10 in use, 8 without
-- these rows, 37 never used. Workspaces that nobody has used yet are left alone.
--
-- Nothing that somebody decided is overwritten:
--   * A workspace with any decision about wiki changes, also a switched-off one, keeps exactly what it has.
--   * The newest rollout decision counts. If it disables the capability, or a person rejected it, the
--     workspace is skipped.
--   * A refusal by the software is no such decision. ToolBrokerRolloutService records those with a
--     rejection_reason in its evidence. One of the 8 has one: Northstar, 2026-08-31 14:27 UTC, "Operator
--     activation is not allowed for this exact capability version and target stage." fixture-group-4296 got the same
--     refusal 33 seconds earlier and was released later. The refusal stays, and a new decision follows it.

-- Row security is forced for the owner too. It is lifted for this one write and restored below.
ALTER TABLE public.ai_runtime_profile NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_au7_governance_decision NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_rollout_decision NO FORCE ROW LEVEL SECURITY;

DO $backfill$
DECLARE workspaces integer; released integer;
BEGIN
  WITH eligible AS MATERIALIZED (
    SELECT used.tenant_id, latest.decision IS NULL AS needs_rollout
    FROM (SELECT DISTINCT tenant_id FROM public.ai_runtime_profile) AS used
    LEFT JOIN LATERAL (
      SELECT rollout.decision, rollout.to_stage FROM public.tool_broker_capability_rollout_decision AS rollout
      WHERE rollout.tenant_id = used.tenant_id AND rollout.capability_id = 'semantics.wiki.edit' AND rollout.capability_version = '1.0.0'
        AND NOT (rollout.decision = 'rejected' AND rollout.evidence_json ->> 'schema' = 'sara.toolbroker.rollout-decision-evidence.v1'
          AND rollout.evidence_json ->> 'rejection_reason' IS NOT NULL)
      ORDER BY rollout.decision_sequence DESC LIMIT 1
    ) AS latest ON true
    WHERE NOT EXISTS (SELECT 1 FROM public.atomic_unit_au7_governance_decision AS decided
        WHERE decided.tenant_id = used.tenant_id AND decided.consumer_id = 'object-wiki' AND decided.capability_id = 'semantics.wiki.edit')
      AND (latest.decision IS NULL OR (latest.decision = 'applied' AND latest.to_stage NOT IN ('disabled', 'shadow')))
  ), rollout_values AS (
    SELECT tenant_id, 'SARA-281:existing-workspace:semantics.wiki.edit' AS idempotency_key,
      'A workspace in use lets people withdraw their own statements.' AS reason,
      -- What ToolBrokerRolloutService writes for this decision, in the key order its hash uses.
      '{"rejection_reason":null,"requested_reason":"A workspace in use lets people withdraw their own statements.","schema":"sara.toolbroker.rollout-decision-evidence.v1","scorecard":{"all_gates_passed":false,"artifact_hashes":[],"critical_regression_count":null,"current_broader_suite_blocker":null,"current_broader_suite_passed":true,"current_broader_suite_required":false,"exact_capability_version":false,"gates_valid":false,"no_critical_regression":false,"representative_qualification_present":false,"representative_suite_artifact_hash":null,"requested_id":null,"resolved_id":null,"sample_size":null,"scorecard_reproduction_artifact_hash":null,"status":null},"transition":{"current_decision_id":null,"direct_canary_allowed":false,"direct_canary_opt_in":false,"emergency_disabled":false,"expected_decision_id":null,"from_stage":null,"legal_transition":true,"operator_activation_allowed":true,"operator_activation_opt_in":true,"operator_activation_scorecard_required":false,"operator_activation_target_stage":"default","promotion_scorecard_required":false,"target_scorecard_required":false,"to_stage":"default"}}' AS evidence
    FROM eligible WHERE needs_rollout
  ), rollouts AS (
    INSERT INTO public.tool_broker_capability_rollout_decision (tenant_id, capability_id, capability_version, idempotency_key,
      to_stage, decision, reason, evidence_json, decision_hash)
    SELECT tenant_id, 'semantics.wiki.edit', '1.0.0', idempotency_key, 'default', 'applied', reason, evidence::jsonb,
      encode(sha256(convert_to('{"capability_id":"semantics.wiki.edit","capability_version":"1.0.0","decided_by":null,"decision":"applied","emergency_disabled":false,"evidence":'
        || evidence || ',"from_stage":null,"idempotency_key":"' || idempotency_key || '","reason":"' || reason
        || '","scorecard_id":null,"tenant_id":"' || tenant_id || '","to_stage":"default"}', 'UTF8')), 'hex')
    FROM rollout_values
    ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  ), decisions AS (
    INSERT INTO public.atomic_unit_au7_governance_decision (tenant_id, consumer_id, object_family, profile_id, label_key,
      source_class, capability_id, capability_version, stage, enabled, decision_revision, evidence_hash, allowed_operations, decided_by)
    SELECT tenant_id, 'object-wiki', family, 'object_wiki.v1', label, 'current-policy-visible-lineage', 'semantics.wiki.edit', '1.0.0',
      'default', true, 'wiki-item-actions-own-chat-statement-v1',
      encode(sha256(convert_to(concat_ws('|', 'SARA-281 owner decision 2026-12-30', tenant_id, family, label), 'UTF8')), 'hex'),
      ARRAY['governed_update'], 'policy'
    FROM eligible
    CROSS JOIN unnest(ARRAY['contact', 'initiative', 'company', 'user', 'chat_thread', 'email_thread']) AS family
    CROSS JOIN unnest(ARRAY['chat.active_object', 'chat.commitment', 'chat.confirmed_decision', 'chat.current_goal', 'chat.open_question',
      'chat.pending_action', 'chat.rejected_option', 'chat.source_fact', 'chat.stable_constraint', 'chat.terminology', 'chat.user_asked',
      'chat.user_correction', 'person.attribute', 'person.biography_event', 'person.relation', 'person.style_note',
      'user.communication_preference', 'user.owner_statement', 'user.scheduling_preference', 'user.terminology_preference',
      'user.weekly_priority']) AS label
    ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING
    RETURNING tenant_id
  )
  SELECT count(DISTINCT tenant_id), count(*) INTO workspaces, released FROM decisions;
  RAISE NOTICE 'Own statement withdrawal: % existing workspaces, % rows', workspaces, released;
END
$backfill$;

ALTER TABLE public.ai_runtime_profile FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_au7_governance_decision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_capability_rollout_decision FORCE ROW LEVEL SECURITY;
