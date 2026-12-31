-- Generated at insert and for existing rows without changing assertion contents.
ALTER TABLE public.atomic_unit
  ADD COLUMN IF NOT EXISTS search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig,
      coalesce(label_key, '') || ' ' || coalesce(value_json::text, '') || ' ' || coalesce(qualifiers_json::text, ''))
  ) STORED;
