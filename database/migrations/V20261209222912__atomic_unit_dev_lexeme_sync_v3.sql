-- Compute stems only for development lexemes missing from the vocabulary.
SET LOCAL ROLE sara_migration_admin;

CREATE FUNCTION public.atomic_unit_dev_lexeme_sync_v3()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_unit public.atomic_unit%ROWTYPE;
  new_unit public.atomic_unit%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.label_key LIKE 'dev.%' THEN
    old_unit := OLD;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.label_key LIKE 'dev.%' THEN
    new_unit := NEW;
  END IF;
  IF old_unit.id IS NULL AND new_unit.id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Readers join through unit lexemes, so vocabulary rows can outlive their membership.
  INSERT INTO public.atomic_unit_dev_vocabulary (tenant_id, workspace_key, lexeme, german_stems, english_stems)
  SELECT new_unit.tenant_id, new_unit.workspace_key, word.lexeme COLLATE "C",
    coalesce(ts_lexize('pg_catalog.german_stem', word.lexeme), '{}'::text[]),
    coalesce(ts_lexize('pg_catalog.english_stem', word.lexeme), '{}'::text[])
  FROM unnest(tsvector_to_array(new_unit.search_tsv)) AS word(lexeme)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = new_unit.tenant_id
      AND v.workspace_key = new_unit.workspace_key
      AND v.lexeme = word.lexeme COLLATE "C"
  )
  ORDER BY word.lexeme COLLATE "C"
  ON CONFLICT (tenant_id, workspace_key, lexeme) DO NOTHING;

  IF old_unit.id IS NOT NULL THEN
    DELETE FROM public.atomic_unit_dev_lexeme l
    WHERE l.tenant_id = old_unit.tenant_id AND l.workspace_key = old_unit.workspace_key
      AND l.unit_id = old_unit.id;
  END IF;

  INSERT INTO public.atomic_unit_dev_lexeme
    (tenant_id, workspace_key, unit_id, lexeme, position_count, has_last_position)
  SELECT new_unit.tenant_id, new_unit.workspace_key, new_unit.id, word.lexeme,
    cardinality(word.positions), 16383 = ANY(word.positions)
  FROM unnest(new_unit.search_tsv) AS word(lexeme, positions, weights);

  RETURN NULL;
END;
$sync$;
ALTER FUNCTION public.atomic_unit_dev_lexeme_sync_v3() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_lexeme_sync_v3() FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE TRIGGER atomic_unit_dev_lexeme_sync_v1
AFTER INSERT OR DELETE OR UPDATE OF search_tsv, label_key ON public.atomic_unit
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_dev_lexeme_sync_v3();
