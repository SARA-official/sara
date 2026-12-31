-- Retain the source and exact sentence used for each append-only judgment.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.b_result_statement_check ADD COLUMN source_ref text, ADD COLUMN quote text;
