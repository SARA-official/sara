-- Schema V1 / 21.91: stored content identity on asset_text for the document copy count.
-- Additive only. No column, row, grant, owner or RLS policy is changed or removed.
--
-- documentReadSelectors.documentCopiesColumn used to compute the text identity of every
-- version per read as COALESCE(NULLIF(content_hash, ''), md5(text_plain)) guarded by
-- text_plain <> ''. Measured on an isolated copy of the Demo data (12.12.2026): a document
-- detail read cost 236273 blocks and 1040.1 ms median; with this stored column and its
-- B-tree the same read took 210 blocks and 43.6 ms with a byte-identical copy count
-- (md5 2e671349f935fe9794cd17ec4d571a28 over 500 documents, 0 deviations).
--
-- GENERATED ALWAYS ... STORED fills the existing 24163 of 24244 rows that carry text while
-- the table is rewritten (226 MB, 114 s on the copy) and keeps every later insert and update
-- in sync without any writer naming the column. Flyway applies migrations transactionally,
-- so a concurrent index build is not possible (see V20261010174010); the ordinary
-- CREATE INDEX takes SHARE on asset_text and blocks writes for the build, bounded here by
-- lock_timeout for acquisition.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.asset_text ADD COLUMN IF NOT EXISTS content_identity text
  GENERATED ALWAYS AS (CASE WHEN text_plain <> '' THEN COALESCE(NULLIF(content_hash, ''), md5(text_plain)) END) STORED;

CREATE INDEX IF NOT EXISTS idx_asset_text_content_identity
ON public.asset_text USING btree (content_identity);

COMMENT ON COLUMN public.asset_text.content_identity IS
  'Stored text identity (content hash or md5 of text_plain) used by the document copy count; null when the version carries no text.';
