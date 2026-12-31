SET LOCAL lock_timeout = '2s';

-- Additive generations preserve all legacy body/hash locators and all earlier speaker-view locators.
-- No existing email_message, body or knowledge row is rewritten.
CREATE TABLE public.email_message_speaker_view (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  source_account_id uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  segments_version integer NOT NULL CHECK (segments_version > 0),
  segments_hash text NOT NULL CHECK (segments_hash ~ '^[0-9a-f]{64}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('html','text')),
  view_text text NOT NULL,
  view_hash text NOT NULL CHECK (view_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT email_message_speaker_view_message_fk FOREIGN KEY (tenant_id,email_message_id)
    REFERENCES public.email_message(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT email_message_speaker_view_generation UNIQUE (tenant_id,email_message_id,source_hash,segments_version,segments_hash),
  CONSTRAINT email_message_speaker_view_tenant_id UNIQUE (tenant_id,id)
);
CREATE INDEX email_message_speaker_view_mailbox_idx
  ON public.email_message_speaker_view(tenant_id,user_id,source_account_id,email_message_id);
ALTER TABLE public.email_message_speaker_view OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_speaker_view ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_speaker_view FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_message_speaker_view
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.email_message_speaker_view FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_message_speaker_view TO sara_app;

CREATE TABLE public.email_message_segment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  view_id uuid NOT NULL,
  index integer NOT NULL CHECK (index >= 0),
  kind text NOT NULL CHECK (kind IN ('own_text','inline_reply','quoted','signature','quoted_signature','quote_header','unattributed_quote','system_banner')),
  start_char integer NOT NULL CHECK (start_char >= 0),
  end_char integer NOT NULL CHECK (end_char >= start_char),
  text_hash text NOT NULL CHECK (text_hash ~ '^[0-9a-f]{64}$'),
  author_email text,
  author_name text,
  author_role text CHECK (author_role IN ('me','counterpart')),
  contact_ref uuid,
  sent_at text,
  via text NOT NULL CHECK (via IN ('diff','header','html','history')),
  confidence text NOT NULL CHECK (confidence IN ('high','low')),
  orig_message_id uuid,
  source_start integer NOT NULL CHECK (source_start >= 0),
  source_end integer NOT NULL CHECK (source_end >= source_start),
  quoted boolean NOT NULL,
  links jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(links) = 'array'),
  reply_to_segment integer CHECK (reply_to_segment >= 0),
  edit text CHECK (edit IN ('modified','shortened')),
  CONSTRAINT email_message_segment_view_fk FOREIGN KEY (tenant_id,view_id)
    REFERENCES public.email_message_speaker_view(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT email_message_segment_position UNIQUE (tenant_id,view_id,index)
);
ALTER TABLE public.email_message_segment OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_segment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_segment FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_message_segment
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.email_message_segment FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_message_segment TO sara_app;
COMMENT ON TABLE public.email_message_speaker_view IS
  'Immutable source/version generations. Re-import retains generation IDs; changed raw source or segmenter version appends a generation. Legacy email body fields remain untouched by backfill.';
COMMENT ON TABLE public.email_message_segment IS
  'Ordered lossless spans of parent view_text. start_char/end_char count JavaScript UTF-16 code units; text is derived by slicing the immutable parent. Quotes and source headers are retained.';
