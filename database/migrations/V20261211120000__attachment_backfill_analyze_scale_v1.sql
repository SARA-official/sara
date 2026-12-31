-- The full attachment backfill (prepared_attachment_backfill_v3 without a change floor)
-- planned with statistics of email_attachment from 20.11.2026: the root CTE was estimated at 1 row
-- (actual 34,514), the joins ran as nested loops over CTE scans, one run took 544 s. After ANALYZE
-- the same statement took 2.5 s. The default threshold (50 + 10 %) left the table 21 days without an
-- analyze. A 2 % scale factor on the source tables of the backfill lets the existing autovacuum daemon
-- analyze them about five times as often; an analyze samples rows, it does not read the whole table.
ALTER TABLE public.email_attachment SET (autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.email_attachment_source SET (autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.assets SET (autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.asset_versions SET (autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE public.asset_text_segment SET (autovacuum_analyze_scale_factor = 0.02);
