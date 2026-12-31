SET LOCAL lock_timeout='2s';
ALTER TABLE public.lagebild_hint_judgment ADD COLUMN workload text NOT NULL DEFAULT 'lagebild.hint_judgment';
ALTER TABLE public.lagebild_hint_judgment ADD CONSTRAINT lagebild_hint_workload_check
 CHECK(workload IN ('lagebild.hint_judgment','lagebild.hint_semantics')) NOT VALID;
ALTER TABLE public.lagebild_hint_judgment VALIDATE CONSTRAINT lagebild_hint_workload_check;
-- No new section/queue: the finished hints live in important_mail.payload.saved_hints.
-- Source/privacy fencing and existing rollout remain authoritative.
