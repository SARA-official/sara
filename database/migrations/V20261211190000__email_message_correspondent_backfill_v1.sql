-- The correspondent backfill runs under forced RLS and fills a database built from the
-- migrations.
--
-- V20261211130000 ran as sara_migration_admin, which sees 0 rows of email_message under FORCE ROW
-- LEVEL SECURITY, so its backfill wrote nothing; the maintainer filled Demo by hand (404.678 rows
-- for 164.518 mails). A database rebuilt from the migrations stayed empty. This migration repeats
-- the same projection, idempotently, through the existing BYPASSRLS role sara_rls_definer (pattern
-- of V20261210213000: temporary grants, SET LOCAL ROLE, revoke again in this transaction).
--
-- Per tenant, in portions of at most 5,000 mails, ON CONFLICT DO NOTHING. On Demo the hand fill
-- makes this a null run (0 inserted); a fresh database gets the rows. The trigger
-- email_message_correspondent_project_v1 from V20261211130000 stays the only writer for new or
-- changed mails; this backfill never deletes or updates a row.
SET LOCAL lock_timeout = '5s';

-- sara_rls_definer already holds SELECT on public.email_message in the Schema V1 baseline; only the
-- insert into the projection table is added here and removed again below.
GRANT INSERT, SELECT ON public.email_message_correspondent_v1 TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

DO $correspondent_backfill$
DECLARE
  portion_size CONSTANT integer := 5000;
  tenant_record record;
  cursor_id uuid;
  last_id uuid;
  portion_count integer;
BEGIN
  FOR tenant_record IN
    SELECT DISTINCT m.tenant_id FROM public.email_message m ORDER BY m.tenant_id
  LOOP
    cursor_id := '00000000-0000-0000-0000-000000000000';
    LOOP
      SELECT count(*), (array_agg(page.id ORDER BY page.id DESC))[1] INTO portion_count, last_id
        FROM (
          SELECT m.id
            FROM public.email_message m
           WHERE m.tenant_id = tenant_record.tenant_id
             AND m.id > cursor_id
           ORDER BY m.id
           LIMIT portion_size
        ) page;
      EXIT WHEN portion_count = 0;

      INSERT INTO public.email_message_correspondent_v1
        (tenant_id, user_id, message_id, role, position, address, domain)
      SELECT m.tenant_id, m.user_id, m.id, 'from', 1,
             m.from_email_norm, split_part(m.from_email_norm, '@', 2)
        FROM public.email_message m
       WHERE m.tenant_id = tenant_record.tenant_id
         AND m.id > cursor_id AND m.id <= last_id
         AND m.from_email_norm IS NOT NULL
      UNION ALL
      SELECT m.tenant_id, m.user_id, m.id, src.role, entry.ordinality,
             entry.value, split_part(entry.value, '@', 2)
        FROM public.email_message m
        CROSS JOIN LATERAL (VALUES ('to', m.to_emails_norm), ('cc', m.cc_emails_norm), ('bcc', m.bcc_emails_norm)) AS src(role, items)
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(src.items) = 'array' THEN src.items ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS entry(value, ordinality)
       WHERE m.tenant_id = tenant_record.tenant_id
         AND m.id > cursor_id AND m.id <= last_id
         AND entry.value IS NOT NULL
      ON CONFLICT (message_id, role, position) DO NOTHING;

      cursor_id := last_id;
      EXIT WHEN portion_count < portion_size;
    END LOOP;
  END LOOP;
END
$correspondent_backfill$;

SET LOCAL ROLE sara_migration_admin;
REVOKE INSERT, SELECT ON public.email_message_correspondent_v1 FROM sara_rls_definer;