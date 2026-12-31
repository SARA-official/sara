SET LOCAL lock_timeout = '2s';
-- Wiki item action "Bestätigen" (AU7 action `confirm` on target_kind 'unit') can never be recorded.
-- ObjectWikiItemActionService always submits target_kind 'unit' with expected_revision NULL, a
-- policy revision and the fenced head versions, and AtomicUnitGovernedSemanticAdapter has a
-- dedicated unit-confirm branch for exactly that shape (confirmUnitHeads, design section E: a new
-- user_confirmed assessment, head re-affirmed one version higher). But
-- atomic_unit_governed_action_precondition_check still admits `confirm` only as a candidate
-- decision (target_kind 'candidate' with expected_revision), so the coordinator's audit row
-- fails with 23514 before the semantic step runs -> HTTP 500 on Demo 2026-10-16
-- (object_wiki_revision 74a6ddeb-cf7c-4f4c-ae81-a85878e0e0b5).
--
-- The check is the stale side, not the caller: the candidate shape cannot express a unit
-- confirmation (a unit has no candidate revision), and the unit-confirm semantic path is built and
-- replay-proven. Narrowest widening: one new disjunct, `confirm` on a unit with the same fences
-- every other unit action requires (expected_policy_revision NOT NULL, non-empty
-- expected_head_versions). Every existing disjunct is unchanged, byte for byte. Widening a CHECK
-- cannot invalidate existing rows.

ALTER TABLE public.atomic_unit_governed_action
  DROP CONSTRAINT atomic_unit_governed_action_precondition_check,
  ADD CONSTRAINT atomic_unit_governed_action_precondition_check CHECK ((((action = ANY (ARRAY['confirm'::text, 'reject'::text])) AND (target_kind = 'candidate'::text) AND (expected_revision IS NOT NULL)) OR ((action = ANY (ARRAY['correct'::text, 'invalidate'::text, 'retract'::text, 'forget'::text])) AND (target_kind = 'unit'::text) AND (expected_policy_revision IS NOT NULL) AND (expected_head_versions <> '{}'::jsonb)) OR ((action = 'promote_scope'::text) AND (((target_kind = 'candidate'::text) AND (expected_revision IS NOT NULL)) OR ((target_kind = 'unit'::text) AND (expected_policy_revision IS NOT NULL) AND (expected_head_versions <> '{}'::jsonb)))) OR ((action = 'confirm'::text) AND (target_kind = 'unit'::text) AND (expected_policy_revision IS NOT NULL) AND (expected_head_versions <> '{}'::jsonb))));
