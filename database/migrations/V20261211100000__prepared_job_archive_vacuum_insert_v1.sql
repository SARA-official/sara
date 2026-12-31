-- Prepared_job_archive only receives inserts. With the default insert scale factor (0.2)
-- the next insert autovacuum waits for ~326k new rows, so the visibility map stays stale and the
-- index-only count of the run inventory reads the heap (measured 2026-12-10: last autovacuum
-- 2026-11-17, 51.6 % of pages all-visible, 796,768 heap fetches in one run_inventory_cutoff_v3 call).
ALTER TABLE public.prepared_job_archive SET (autovacuum_vacuum_insert_scale_factor = 0.01, autovacuum_vacuum_insert_threshold = 1000);
