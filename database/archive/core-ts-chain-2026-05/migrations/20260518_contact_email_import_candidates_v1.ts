/**
 * Migration: review-first contact import candidates from email intelligence.
 */

export const up = `
CREATE TABLE IF NOT EXISTS contact_email_import_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  email_norm TEXT NOT NULL,
  display_name TEXT NULL,
  title_before TEXT NULL,
  first_name TEXT NULL,
  last_name TEXT NULL,
  title_after TEXT NULL,
  company_name TEXT NULL,
  domain TEXT NULL,
  thread_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  inbound_count INTEGER NOT NULL DEFAULT 0,
  outbound_count INTEGER NOT NULL DEFAULT 0,
  risk_count INTEGER NOT NULL DEFAULT 0,
  last_subject TEXT NULL,
  last_snippet TEXT NULL,
  last_email_message_id UUID NULL REFERENCES email_message(id) ON DELETE SET NULL,
  last_seen_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','merged')),
  suggested_contact_id UUID NULL REFERENCES person(id) ON DELETE SET NULL,
  source_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, email_norm)
);

CREATE INDEX IF NOT EXISTS idx_contact_email_import_candidate_tenant_status
  ON contact_email_import_candidate (tenant_id, status, thread_count DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_contact_email_import_candidate_tenant_last_seen
  ON contact_email_import_candidate (tenant_id, last_seen_at DESC NULLS LAST);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_email_import_candidate TO sara_app;

ALTER TABLE public.contact_email_import_candidate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_email_import_candidate FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.contact_email_import_candidate;
CREATE POLICY sara_app_tenant_isolation ON public.contact_email_import_candidate
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const down = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.contact_email_import_candidate;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.contact_email_import_candidate FROM sara_app;
DROP INDEX IF EXISTS idx_contact_email_import_candidate_tenant_last_seen;
DROP INDEX IF EXISTS idx_contact_email_import_candidate_tenant_status;
DROP TABLE IF EXISTS contact_email_import_candidate;
`
