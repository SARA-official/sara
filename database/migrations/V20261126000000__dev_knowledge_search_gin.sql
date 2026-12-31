-- Build this exact index CONCURRENTLY on Demo before the Flyway record.
-- The indexed vector has the same lexemes as concat_ws over these nullable fields.
CREATE INDEX IF NOT EXISTS idx_atomic_unit_dev_lexical_v1
  ON public.atomic_unit USING gin (
    to_tsvector('simple'::regconfig,
      coalesce(label_key, '') || ' ' || coalesce(value_json::text, '') || ' ' || coalesce(qualifiers_json::text, ''))
  )
  WHERE label_key LIKE 'dev.%';
