-- Normalize forum scope terminology from person -> contact.
-- Safe to run multiple times and safe when forum tables are not present yet.

DO $$
BEGIN
  IF to_regclass('public.forum_thread') IS NULL THEN
    RETURN;
  END IF;

  EXECUTE $q$
    UPDATE public.forum_thread
    SET scope_type = 'contact'
    WHERE scope_type = 'person'
  $q$;

  EXECUTE $q$
    ALTER TABLE public.forum_thread
      DROP CONSTRAINT IF EXISTS forum_thread_scope_type_check
  $q$;

  EXECUTE $q$
    ALTER TABLE public.forum_thread
      ADD CONSTRAINT forum_thread_scope_type_check
      CHECK (scope_type IN ('global', 'project', 'company', 'contact', 'task'))
  $q$;
END $$;
