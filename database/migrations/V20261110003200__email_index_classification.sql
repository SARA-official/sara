SET LOCAL lock_timeout = '2s';
-- 8.35 S-01: independent, derived Jev verdicts; never an import/enrichment admission.
CREATE TABLE public.email_index_classification (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  class text CHECK (class IN ('noise','signal')),
  sender_kind text NOT NULL CHECK (sender_kind IN ('own_address','known_contact','mailing_list','auto_generated','unknown')),
  reason text,
  provider text NOT NULL DEFAULT 'typesafe' CHECK (provider='typesafe'),
  model text,
  confidence double precision CHECK (confidence >= 0 AND confidence <= 1),
  is_inquiry boolean,
  inquiry_confidence double precision CHECK (inquiry_confidence >= 0 AND inquiry_confidence <= 1),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts > 0),
  last_error_code text,
  next_retry_at timestamptz,
  PRIMARY KEY (tenant_id,email_message_id),
  FOREIGN KEY (tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE,
  CHECK ((class IS NOT NULL AND reason IS NOT NULL AND model IS NOT NULL AND confidence IS NOT NULL
    AND is_inquiry IS NOT NULL AND inquiry_confidence IS NOT NULL
    AND last_error_code IS NULL AND next_retry_at IS NULL)
    OR (class IS NULL AND reason IS NULL AND model IS NULL AND confidence IS NULL
      AND is_inquiry IS NULL AND inquiry_confidence IS NULL
      AND last_error_code IS NOT NULL AND next_retry_at IS NOT NULL))
);
ALTER TABLE public.email_index_classification OWNER TO sara_migration_admin;
ALTER TABLE public.email_index_classification ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_index_classification FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_owner_isolation ON public.email_index_classification FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id)
    AND user_id = NULLIF(current_setting('app.user_id',true),'')::uuid
    AND EXISTS (SELECT 1 FROM public.email_message owner_mail
      WHERE owner_mail.tenant_id=email_index_classification.tenant_id
        AND owner_mail.id=email_index_classification.email_message_id
        AND owner_mail.user_id=email_index_classification.user_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id)
    AND user_id = NULLIF(current_setting('app.user_id',true),'')::uuid
    AND EXISTS (SELECT 1 FROM public.email_message owner_mail
      WHERE owner_mail.tenant_id=email_index_classification.tenant_id
        AND owner_mail.id=email_index_classification.email_message_id
        AND owner_mail.user_id=email_index_classification.user_id));
REVOKE ALL ON public.email_index_classification FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.email_index_classification TO sara_app;
CREATE INDEX email_index_classification_retry_idx ON public.email_index_classification(tenant_id,user_id,next_retry_at)
  WHERE class IS NULL;
COMMENT ON TABLE public.email_index_classification IS
  '8.35 independent pre-cutoff mail index sweep; class and inquiry with separate confidences in the same native call; one current verdict per mail/source hash. NULL class is an explicit retryable failure, never noise. No enrichment release in S-01.';
