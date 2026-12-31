-- A search for words inside files compared them with every stored text: 24,269 texts, 129 MB on Demo, 12 s when they were
-- not in memory. This index answers lower(text_plain) LIKE '%words%' from the three-letter parts of the words.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_asset_text_plain_trgm_v1
  ON public.asset_text USING gin (lower(text_plain) gin_trgm_ops);
