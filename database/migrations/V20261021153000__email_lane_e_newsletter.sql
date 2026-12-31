SET LOCAL lock_timeout = '2s';

-- Widen only the intent vocabulary and its existing low-importance mapping.
-- Existing rows, tenant ownership, grants, forced RLS and policies are unchanged.
ALTER TABLE public.email_lane_e_result
  DROP CONSTRAINT email_lane_e_result_intent_check,
  ADD CONSTRAINT email_lane_e_result_intent_check CHECK (
    intent IN ('wants_to_buy_from_us','wants_to_sell_to_us','spam','automated','newsletter','other')
  ),
  DROP CONSTRAINT email_lane_e_result_importance_intent,
  ADD CONSTRAINT email_lane_e_result_importance_intent CHECK (
    importance_override IS NULL OR (importance_override='high' AND intent='wants_to_buy_from_us')
    OR (importance_override='low' AND intent IN ('wants_to_sell_to_us','spam','automated','newsletter'))
  );
