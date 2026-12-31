-- Retire the superseded S81 derivative after its last reader has stopped.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;
DO $retire$
DECLARE rel text; op text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['atomic_unit','atomic_unit_derivation_source','atomic_unit_evidence',
    'atomic_unit_head','atomic_unit_transition','atomic_unit_assessment','atomic_unit_trash',
    'atomic_unit_supersession_note','atomic_unit_object_link','object_ref'] LOOP
    FOREACH op IN ARRAY ARRAY['insert','update','delete'] LOOP
      IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = format('public.%I',rel)::regclass
        AND tgname='topic_delta_'||op AND tgfoid='public.development_topic_delta()'::regprocedure
        AND NOT tgisinternal) THEN RAISE EXCEPTION 'S81_UNEXPECTED_TRIGGER % %',rel,op; END IF;
      EXECUTE format('DROP TRIGGER %I ON public.%I','topic_delta_'||op,rel);
    END LOOP;
  END LOOP;
END
$retire$;
DROP FUNCTION public.development_topic_delta();
DROP FUNCTION public.development_topic_signals(text[],uuid[]);
DROP FUNCTION public.publish_development_topic_set(bigint,bigint,jsonb);
DROP POLICY topic_reader ON public.development_topic_candidate_set;
DROP FUNCTION public.development_topic_generation();
DROP TABLE public.development_topic_candidate_set;
DROP INDEX public.atomic_unit_dev_vocabulary_simple_idx;
DROP FUNCTION public.development_topic_reader();
