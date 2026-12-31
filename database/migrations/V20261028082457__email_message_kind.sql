-- B-14: provider mailbox kind is distinct from inbound/outbound correspondence direction.
-- DDL ONLY: no history scan, backfill, validation scan, table rewrite or RLS change.
-- New scalar columns use NULL/constant defaults. Product-admin backfill is separate work.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.email_message
  ADD COLUMN message_kind text,
  ADD COLUMN provider_state text DEFAULT 'active',
  ADD COLUMN folder_role text DEFAULT 'other',
  ADD COLUMN provider_flags jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN superseded_by_message_id uuid;

ALTER TABLE public.email_message
  ADD CONSTRAINT email_message_superseded_tenant_fk FOREIGN KEY (tenant_id, superseded_by_message_id)
    REFERENCES public.email_message(tenant_id,id) NOT VALID,
  ADD CONSTRAINT email_message_kind_check CHECK (message_kind IN ('received','sent','draft','sara_draft')) NOT VALID,
  ADD CONSTRAINT email_message_provider_state_check CHECK (provider_state IN ('active','draft','deleted')) NOT VALID,
  ADD CONSTRAINT email_message_folder_role_check CHECK (folder_role IN ('inbox','sent','drafts','trash','spam','archive','other')) NOT VALID;

-- Compatibility for existing insert callers: positive provider draft evidence wins over direction.
-- source_provider='sara' alone is NOT draft evidence (existing ordinary demo messages use it too).
CREATE FUNCTION public.email_message_kind_from_provider_v1(
  p_direction text, p_flags jsonb, p_raw jsonb, p_role text, p_provider text
) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN CASE
      -- Small explicit provider markers are authoritative, including an explicit false.
      -- Positive evidence across markers wins; absent/invalid properties never mean false.
      WHEN p_role='drafts' OR p_flags->>'isDraft'='true' OR p_flags->>'draft'='true'
        OR COALESCE(p_flags->'raw','[]'::jsonb) @> '["\\Draft"]'::jsonb
        OR COALESCE(p_flags->'labels','[]'::jsonb) @> '["DRAFT"]'::jsonb THEN true
      WHEN (p_provider='microsoft' AND jsonb_typeof(p_flags->'isDraft')='boolean')
        OR (p_provider='google' AND jsonb_typeof(p_flags->'labels')='array')
        OR (p_provider='imap' AND (jsonb_typeof(p_flags->'draft')='boolean'
          OR jsonb_typeof(p_flags->'raw')='array'))
        OR (p_provider='sara' AND (jsonb_typeof(p_flags->'draft')='boolean'
          OR jsonb_typeof(p_flags->'isDraft')='boolean')) THEN false
      ELSE p_raw->>'isDraft'='true' OR p_raw#>>'{flags,draft}'='true'
        OR COALESCE(p_raw#>'{flags,raw}','[]'::jsonb) @> '["\\Draft"]'::jsonb
        OR COALESCE(p_raw->'flags','[]'::jsonb) @> '["\\Draft"]'::jsonb
        OR COALESCE(p_raw->'labelIds','[]'::jsonb) @> '["DRAFT"]'::jsonb
      END
    THEN CASE WHEN p_provider='sara' THEN 'sara_draft' ELSE 'draft' END
    WHEN p_role='sent' OR p_direction='outbound'
      OR COALESCE(p_flags->'labels','[]'::jsonb) @> '["SENT"]'::jsonb THEN 'sent'
    WHEN (p_provider='microsoft' AND jsonb_typeof(p_flags->'isDraft')='boolean')
      OR (p_provider='google' AND jsonb_typeof(p_flags->'labels')='array')
      OR (p_provider='imap' AND (jsonb_typeof(p_flags->'draft')='boolean'
        OR jsonb_typeof(p_flags->'raw')='array')) THEN 'received'
    WHEN COALESCE(p_raw->'labelIds','[]'::jsonb) @> '["SENT"]'::jsonb THEN 'sent'
    ELSE 'received' END
$$;
ALTER FUNCTION public.email_message_kind_from_provider_v1(text,jsonb,jsonb,text,text) OWNER TO sara_migration_admin;

-- Historical rows remain NULL until the separately governed product-admin backfill.
-- This scalar fallback preserves explicit kinds and does not require a table-wide UPDATE.
CREATE FUNCTION public.email_message_effective_kind_v1(
  p_stored_kind text, p_direction text, p_flags jsonb, p_raw jsonb, p_role text, p_provider text
) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN p_stored_kind IN ('received','sent','draft','sara_draft') THEN p_stored_kind
    ELSE public.email_message_kind_from_provider_v1(p_direction,p_flags,p_raw,p_role,p_provider) END
$$;
ALTER FUNCTION public.email_message_effective_kind_v1(text,text,jsonb,jsonb,text,text) OWNER TO sara_migration_admin;

-- A constant 'active' stored default never overrides affirmative provider deletion evidence.
-- Kind and provider deletion state are separate: a trashed draft remains a draft in provenance.
CREATE FUNCTION public.email_message_effective_provider_state_v1(
  p_stored_state text, p_deleted_at timestamptz, p_flags jsonb, p_raw jsonb, p_role text, p_kind text
) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN p_stored_state='deleted' OR p_deleted_at IS NOT NULL OR p_role='trash'
      OR p_flags->>'deleted'='true'
      OR COALESCE(p_flags->'labels','[]'::jsonb) @> '["TRASH"]'::jsonb
      OR COALESCE(p_flags->'raw','[]'::jsonb) @> '["\\Deleted"]'::jsonb THEN 'deleted'
    -- Deletion stays conservative: a stored default or a negative marker cannot hide
    -- affirmative TRASH/Deleted provenance in the raw provider snapshot.
    WHEN p_raw#>>'{flags,deleted}'='true'
      OR COALESCE(p_raw->'labelIds','[]'::jsonb) @> '["TRASH"]'::jsonb
      OR COALESCE(p_raw#>'{flags,raw}','[]'::jsonb) @> '["\\Deleted"]'::jsonb
      OR COALESCE(p_raw->'flags','[]'::jsonb) @> '["\\Deleted"]'::jsonb THEN 'deleted'
    WHEN p_kind IN ('draft','sara_draft') THEN 'draft'
    ELSE 'active' END
$$;
ALTER FUNCTION public.email_message_effective_provider_state_v1(text,timestamptz,jsonb,jsonb,text,text) OWNER TO sara_migration_admin;

CREATE FUNCTION public.email_message_initialize_kind_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF NEW.message_kind IS NULL THEN
    NEW.message_kind := public.email_message_kind_from_provider_v1(
      NEW.direction,NEW.flags,NEW.raw,NEW.folder_role,NEW.source_provider::text);
  END IF;
  IF NEW.message_kind IN ('draft','sara_draft') THEN
    NEW.direction := 'outbound';
    IF COALESCE(NEW.folder_role,'other')='other' THEN NEW.folder_role := 'drafts'; END IF;
    IF COALESCE(NEW.provider_state,'active')='active' THEN NEW.provider_state := 'draft'; END IF;
  END IF;
  NEW.provider_state := public.email_message_effective_provider_state_v1(
    NEW.provider_state,NEW.deleted_at,NEW.flags,NEW.raw,NEW.folder_role,NEW.message_kind);
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.email_message_initialize_kind_v1() OWNER TO sara_migration_admin;
CREATE TRIGGER email_message_initialize_kind_v1
BEFORE INSERT ON public.email_message FOR EACH ROW
EXECUTE FUNCTION public.email_message_initialize_kind_v1();

COMMENT ON COLUMN public.email_message.message_kind IS 'Provider mailbox kind; NULL history is read through email_message_effective_kind_v1 until governed backfill.';
COMMENT ON COLUMN public.email_message.superseded_by_message_id IS 'Canonical sent row in the same tenant/mailbox that replaced this draft; never a historical version chain.';
