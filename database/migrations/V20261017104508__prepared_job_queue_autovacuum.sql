SET LOCAL lock_timeout = '2s';

-- prepared_job is a hot queue table (~1.8 M rows). With the default scale factor (0.2)
-- autovacuum waits for ~350k dead rows, so cancelled/completed rows stay in the partial claim
-- index and every claim scans them (measured 2026-10-17: 0.4-40 s, 0.9 ms after VACUUM).
ALTER TABLE public.prepared_job SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 1000,
  autovacuum_analyze_scale_factor = 0.02,
  autovacuum_analyze_threshold = 1000
);
