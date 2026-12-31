SET LOCAL lock_timeout = '2s';
-- Wiki pages at the admission bound no longer fit their storage cap (plan item 1.9 acceptance).
-- Measured on Demo 2026-10-16: contact page object_ref fcdb7c21 (250 units) = 272,029 B and the Nora
-- page 1825afaa = 275,090 B against the 262,144 B cap on object_projection content, so both
-- regenerations failed permanently with WIKI_PROJECTION_TOO_LARGE and kept serving an old page.
-- The page renders every admitted unit (OBJECT_WIKI_MAX_UNITS = 250, owner rule: no silent
-- truncation), so the cap -- not the page -- is what is out of calibration: the 2026-09-05
-- measurement already put 250 units at 358,132 B before compaction.
--
-- New cap 524,288 B = ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES, the cipher guard every stored
-- page already passes in process. That leaves ~1.9x headroom over the largest page measured and
-- one bound instead of two disagreeing ones. Only the two content numbers change; every other
-- disjunct is byte for byte the live definition. Widening a CHECK cannot invalidate existing
-- rows (83 rows / 11 MB on Demo, re-validation is instant). Pages beyond the new cap still fail
-- LOUDLY with the byte count (WIKI_PROJECTION_TOO_LARGE), never truncated.

ALTER TABLE public.object_projection
  DROP CONSTRAINT object_projection_bounds_check,
  ADD CONSTRAINT object_projection_bounds_check CHECK (((char_length(projection_type) >= 1) AND (char_length(projection_type) <= 160) AND ((char_length(record_type) >= 1) AND (char_length(record_type) <= 160)) AND ((char_length(language) >= 1) AND (char_length(language) <= 32)) AND ((char_length(content_schema) >= 1) AND (char_length(content_schema) <= 200)) AND ((char_length(selection_revision) >= 1) AND (char_length(selection_revision) <= 200)) AND (schema_version > 0) AND ((stale_after IS NULL) OR (stale_after > generated_at)) AND ((content_ciphertext IS NULL) OR (octet_length(content_ciphertext) <= 524288)) AND ((content_nonce IS NULL) OR (octet_length(content_nonce) = 12)) AND ((content_tag IS NULL) OR (octet_length(content_tag) = 16)) AND ((content_key_version IS NULL) OR ((char_length(content_key_version) >= 1) AND (char_length(content_key_version) <= 64) AND (content_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'::text))))),
  DROP CONSTRAINT object_projection_json_bounds_check,
  ADD CONSTRAINT object_projection_json_bounds_check CHECK (((pg_column_size(coverage_json) <= 32768) AND (pg_column_size(omissions_json) <= 16384) AND (pg_column_size(contradictions_json) <= 65536) AND (pg_column_size(staleness_json) <= 16384) AND (pg_column_size(source_lineage_json) <= 131072) AND ((content_json IS NULL) OR (pg_column_size(content_json) <= 524288))));
