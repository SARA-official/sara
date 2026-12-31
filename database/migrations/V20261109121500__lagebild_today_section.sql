-- 10.78 S-01: one additional stored section in the existing Lagebild mechanism.
-- Preserve every existing section, table/column, owner, grant and RLS policy.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.lagebild_section DROP CONSTRAINT lagebild_section_section_check;
ALTER TABLE public.lagebild_section ADD CONSTRAINT lagebild_section_section_check
  CHECK (section IN ('calendar','tasks','important_mail','weekly_priorities','completed',
    'start_continue','start_workforce','start_learnings','start_context','background','today')) NOT VALID;
ALTER TABLE public.lagebild_section VALIDATE CONSTRAINT lagebild_section_section_check;
