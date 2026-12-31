-- 9.8: add the stored background-work Briefing section. Existing sections remain valid.
-- No rows, owners, grants, policies or FORCE-RLS settings change.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.lagebild_section DROP CONSTRAINT lagebild_section_section_check;
ALTER TABLE public.lagebild_section ADD CONSTRAINT lagebild_section_section_check
  CHECK (section IN ('calendar','tasks','important_mail','weekly_priorities','completed',
    'start_continue','start_workforce','start_learnings','start_context','background')) NOT VALID;
ALTER TABLE public.lagebild_section VALIDATE CONSTRAINT lagebild_section_section_check;
