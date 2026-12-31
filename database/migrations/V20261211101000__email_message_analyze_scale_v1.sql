-- Email_message was last analyzed 64 hours ago (default threshold 50 + 10 % = 17,083 changes,
-- about every 2.8 days at ~6,000 changes per day). A 2 % scale factor gives an auto-analyze about every
-- 14 hours through the existing autovacuum daemon; the analyze samples rows, it does not read the table.
ALTER TABLE public.email_message SET (autovacuum_analyze_scale_factor = 0.02);
