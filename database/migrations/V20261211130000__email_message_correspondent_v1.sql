-- The inbound relationship check reads one row per correspondent address
-- instead of every mail of the tenant.
--
-- Measured on Demo 2026-12-11 02:40 Vienna (internal notes):
-- readInboundRelationship (EmailVerdict.ts) aggregates over all earlier mails of the owner and reads
-- 784.332 blocks per call at one row (786.548 for one owner mail as sara_app). Under sara_app (RLS)
-- PostgreSQL may only use leakproof operators as index conditions; jsonb containment, split_part and
-- lower are not leakproof, so the recipient and domain facts cannot be found through an index on
-- email_message. This table stores address and domain as plain text, one row per address, with the
-- same owner and policy shape as email_message_recipient_v1 (V20261123120000).
--
-- The trigger keeps the projection current for every new or changed mail, the backfill below fills the
-- existing 164.602 mails (Demo). The backfill is idempotent (ON CONFLICT DO NOTHING) and may be run in
-- portions of at most 5,000 mails outside the migration transaction (lesson 2026-12-11 00:39 Vienna:
-- an internal backfill locked atomic_unit for a minute); the trigger covers every mail from creation
-- on, so a portioned backfill never leaves a mail without rows once it has run.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.email_message_correspondent_v1 (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  message_id uuid NOT NULL REFERENCES public.email_message(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('from', 'to', 'cc', 'bcc')),
  position bigint NOT NULL,
  address text NOT NULL,
  domain text NOT NULL,
  PRIMARY KEY (message_id, role, position)
);
CREATE INDEX email_message_correspondent_tenant_address_v1
  ON public.email_message_correspondent_v1 (tenant_id, user_id, address, role);
CREATE INDEX email_message_correspondent_tenant_domain_v1
  ON public.email_message_correspondent_v1 (tenant_id, user_id, domain, role);
ALTER TABLE public.email_message_correspondent_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_correspondent_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_correspondent_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_message_correspondent_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.email_message_correspondent_v1 TO sara_app, service_role;
CREATE POLICY email_correspondent_read_v1 ON public.email_message_correspondent_v1 FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY email_correspondent_service_v1 ON public.email_message_correspondent_v1 FOR SELECT TO service_role USING (true);
CREATE POLICY email_correspondent_owner_v1 ON public.email_message_correspondent_v1 FOR ALL TO sara_migration_admin
  USING (true) WITH CHECK (true);

CREATE FUNCTION public.email_message_correspondent_project_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  DELETE FROM public.email_message_correspondent_v1 WHERE message_id = NEW.id;
  INSERT INTO public.email_message_correspondent_v1 (tenant_id, user_id, message_id, role, position, address, domain)
  SELECT NEW.tenant_id, NEW.user_id, NEW.id, src.role, entry.ordinality,
         entry.value, split_part(entry.value, '@', 2)
    FROM (VALUES ('to', NEW.to_emails_norm), ('cc', NEW.cc_emails_norm), ('bcc', NEW.bcc_emails_norm)) AS src(role, items)
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(src.items) = 'array' THEN src.items ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS entry(value, ordinality)
   WHERE entry.value IS NOT NULL
  UNION ALL
  SELECT NEW.tenant_id, NEW.user_id, NEW.id, 'from', 1,
         NEW.from_email_norm, split_part(NEW.from_email_norm, '@', 2)
   WHERE NEW.from_email_norm IS NOT NULL;
  RETURN NULL;
END $fn$;
ALTER FUNCTION public.email_message_correspondent_project_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_correspondent_project_v1() FROM PUBLIC;
CREATE TRIGGER email_message_correspondent_project_v1
  AFTER INSERT OR UPDATE OF tenant_id, user_id, from_email_norm, to_emails_norm, cc_emails_norm, bcc_emails_norm
  ON public.email_message
  FOR EACH ROW EXECUTE FUNCTION public.email_message_correspondent_project_v1();

-- Backfill of the existing mails in one statement. Portioned form for a manual run outside the
-- migration transaction (5,000 mails per transaction):
--   INSERT INTO public.email_message_correspondent_v1 (...)
--   SELECT ... FROM public.email_message m
--    WHERE m.id > :cursor AND m.id <= (SELECT max(id) FROM (SELECT id FROM public.email_message
--          WHERE id > :cursor ORDER BY id LIMIT 5000) page)
--   ON CONFLICT (message_id, role, position) DO NOTHING;
INSERT INTO public.email_message_correspondent_v1 (tenant_id, user_id, message_id, role, position, address, domain)
SELECT m.tenant_id, m.user_id, m.id, 'from', 1,
       m.from_email_norm, split_part(m.from_email_norm, '@', 2)
  FROM public.email_message m
 WHERE m.from_email_norm IS NOT NULL
UNION ALL
SELECT m.tenant_id, m.user_id, m.id, src.role, entry.ordinality,
       entry.value, split_part(entry.value, '@', 2)
  FROM public.email_message m
  CROSS JOIN LATERAL (VALUES ('to', m.to_emails_norm), ('cc', m.cc_emails_norm), ('bcc', m.bcc_emails_norm)) AS src(role, items)
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(src.items) = 'array' THEN src.items ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS entry(value, ordinality)
 WHERE entry.value IS NOT NULL
ON CONFLICT (message_id, role, position) DO NOTHING;

ALTER TABLE public.calendar_attendee
  ADD COLUMN email_norm text GENERATED ALWAYS AS (lower(btrim(email))) STORED;
CREATE INDEX calendar_attendee_email_norm_v1 ON public.calendar_attendee (email_norm);