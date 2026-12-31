-- Kept in its own Flyway transaction: validation takes SHARE UPDATE EXCLUSIVE,
-- compatible with ordinary reads/writes, rather than extending the prior DDL lock.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.ai_budget_reservation_event
  VALIDATE CONSTRAINT ai_budget_reservation_event_state_check;
