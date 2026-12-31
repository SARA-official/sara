-- Wiki item action "Zurückziehen" (Withdraw, AU7 action `retract`) can never apply on the current
-- schema. AtomicUnitGovernedSemanticAdapter.blockUnitHeads writes the head row of a retract as
-- previous_state 'active' -> next_state 'inactive' with new_head_exposure_state 'inactive', and the
-- head fence trigger atomic_unit_fence_head_v1 requires exactly that: an 'inactive' head exposure
-- must be backed by a transition whose next_state is 'inactive'. But
-- atomic_unit_transition_legal_state_check only admits 'inactive' as the first state of a unit
-- (previous_state IS NULL), so the INSERT fails with 23514 before the head can move.
-- Measured on Demo 2026-10-16 by replaying the retract statements as sara_app in a rolled-back
-- transaction; Confirm and Correct pass the same replay.
--
-- The widening is the narrowest that makes the two existing rules agree: only head rows
-- (affected_head_key IS NOT NULL), only a user retract, only active -> inactive. Every other
-- disjunct is the existing definition, byte for byte. Widening a CHECK cannot invalidate existing
-- rows; the table is small (2.4k rows on Demo), so the re-validation inside the ALTER is instant.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.atomic_unit_transition
  DROP CONSTRAINT atomic_unit_transition_legal_state_check,
  ADD CONSTRAINT atomic_unit_transition_legal_state_check CHECK ((((previous_state IS NULL) AND (next_state = 'inactive'::text)) OR ((previous_state = 'inactive'::text) AND (next_state = ANY (ARRAY['active'::text, 'contradicted'::text, 'invalidated'::text]))) OR ((previous_state = 'active'::text) AND (next_state = ANY (ARRAY['contradicted'::text, 'superseded'::text, 'invalidated'::text, 'expired'::text, 'archived'::text]))) OR ((previous_state = 'contradicted'::text) AND (next_state = ANY (ARRAY['active'::text, 'superseded'::text, 'invalidated'::text, 'expired'::text, 'archived'::text]))) OR ((previous_state = ANY (ARRAY['superseded'::text, 'invalidated'::text, 'expired'::text])) AND (next_state = 'archived'::text)) OR ((previous_state = next_state) AND (transition_type = ANY (ARRAY['reassessed'::text, 'evidence_changed'::text, 'head_reaffirmed'::text]))) OR ((affected_head_key IS NOT NULL) AND (previous_state = 'active'::text) AND (next_state = 'inactive'::text) AND (transition_type = 'user_retract'::text))));
