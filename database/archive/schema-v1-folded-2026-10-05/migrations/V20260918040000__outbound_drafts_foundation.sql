-- W11-A1: one tenant/user-owned draft, durable mutation receipts, and one frozen send job.
-- Authenticated Core derives tenant and user. No client-provided sender address is stored.
CREATE TABLE public.outbound_draft (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'discarded', 'queued')),
  source_account_id uuid REFERENCES public.integration_account(id),
  to_addrs jsonb NOT NULL DEFAULT '[]'::jsonb,
  cc_addrs jsonb NOT NULL DEFAULT '[]'::jsonb,
  bcc_addrs jsonb NOT NULL DEFAULT '[]'::jsonb,
  subject text NOT NULL DEFAULT '',
  body_text text,
  body_html text,
  reply_message_id text,
  thread_id text,
  proposal_source_revision_id uuid,
  contact_id uuid,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbound_draft_owner_id_unique UNIQUE (id, tenant_id, user_id)
);
CREATE INDEX outbound_draft_owner_recent_idx
  ON public.outbound_draft (tenant_id, user_id, updated_at DESC);

CREATE TABLE public.outbound_draft_request (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('create', 'patch', 'discard', 'send')),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  draft_id uuid NOT NULL,
  result_version integer NOT NULL CHECK (result_version > 0),
  result_snapshot jsonb NOT NULL,
  outbound_send_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, request_id),
  FOREIGN KEY (draft_id, tenant_id, user_id)
    REFERENCES public.outbound_draft (id, tenant_id, user_id),
  FOREIGN KEY (outbound_send_id) REFERENCES public.outbound_send(id)
);

ALTER TABLE public.outbound_send
  ADD COLUMN draft_id uuid,
  ADD COLUMN draft_version integer,
  ADD COLUMN request_id uuid,
  ADD COLUMN reply_message_id uuid,
  ADD COLUMN thread_id uuid,
  ADD COLUMN attempt_id text,
  ADD COLUMN lease_owner text,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN retry_eligible boolean NOT NULL DEFAULT false,
  ADD COLUMN provider_reference text,
  ADD COLUMN provider_result jsonb,
  ADD CONSTRAINT outbound_send_draft_owner_fk
    FOREIGN KEY (draft_id, tenant_id, user_id)
    REFERENCES public.outbound_draft (id, tenant_id, user_id),
  ADD CONSTRAINT outbound_send_draft_snapshot_pair CHECK (
    (draft_id IS NULL AND draft_version IS NULL AND request_id IS NULL)
    OR (draft_id IS NOT NULL AND draft_version IS NOT NULL AND request_id IS NOT NULL)
  );
CREATE UNIQUE INDEX outbound_send_draft_once_idx
  ON public.outbound_send (draft_id) WHERE draft_id IS NOT NULL;
CREATE UNIQUE INDEX outbound_send_request_once_idx
  ON public.outbound_send (tenant_id, user_id, request_id) WHERE request_id IS NOT NULL;
ALTER TYPE public.outbound_send_status_enum ADD VALUE IF NOT EXISTS 'delivery_unknown';

-- A2 owns worker behavior. An expired absolute lease must become delivery_unknown;
-- it must never requeue a possibly accepted provider attempt. The attempt key
-- is durable and derived only from tenant, recipient, content identity and the
-- caller request ID; timestamp, lease owner and server nonce are excluded.
CREATE TABLE public.outbound_send_attempt (
  send_id uuid NOT NULL REFERENCES public.outbound_send(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  attempt_id text NOT NULL CHECK (attempt_id ~ '^[0-9a-f]{64}$'),
  outcome text NOT NULL CHECK (outcome IN (
    'claimed', 'accepted', 'accepted_late', 'not_accepted', 'delivery_unknown'
  )),
  provider_reference text,
  provider_result jsonb,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  PRIMARY KEY (send_id, attempt_number)
);
CREATE INDEX outbound_send_attempt_key_idx
  ON public.outbound_send_attempt (attempt_id);
ALTER TABLE public.outbound_send_attempt OWNER TO sara_migration_admin;
ALTER TABLE public.outbound_send_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_send_attempt FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.outbound_send_attempt FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.outbound_send_attempt FOR ALL TO sara_app
  USING (EXISTS (
    SELECT 1 FROM public.outbound_send s
    WHERE s.id = send_id AND public.app_can_access_tenant(s.tenant_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.outbound_send s
    WHERE s.id = send_id AND public.app_can_access_tenant(s.tenant_id)
  ));
GRANT SELECT, INSERT, UPDATE ON public.outbound_send_attempt TO sara_app, service_role;

ALTER TABLE public.outbound_draft OWNER TO sara_migration_admin;
ALTER TABLE public.outbound_draft_request OWNER TO sara_migration_admin;
ALTER TABLE public.outbound_draft ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_draft FORCE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_draft_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_draft_request FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.outbound_draft, public.outbound_draft_request FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.outbound_draft FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
CREATE POLICY sara_app_tenant_isolation ON public.outbound_draft_request FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
GRANT SELECT, INSERT, UPDATE ON public.outbound_draft, public.outbound_draft_request
  TO sara_app, service_role;
