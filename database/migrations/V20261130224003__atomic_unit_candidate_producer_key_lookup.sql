-- Cover all equality predicates in getCandidateByProducerKey.
-- On a live database, prebuild equivalent indexes concurrently on the leaf
-- partitions. The parent statement attaches them and covers future partitions.
SET LOCAL lock_timeout = '5s';

CREATE INDEX idx_atomic_unit_candidate_producer_idempotency
  ON public.atomic_unit_candidate (tenant_id, workspace_key, producer_idempotency_key);
