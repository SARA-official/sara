/**
 * Migration: sent-contact intelligence candidate + linking tables
 */

export const up = `
CREATE TABLE IF NOT EXISTS contact_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  email_norm TEXT NOT NULL,
  display_name TEXT NULL,
  company_name TEXT NULL,
  language TEXT NULL,
  outbound_count INTEGER NOT NULL DEFAULT 0,
  inbound_count INTEGER NOT NULL DEFAULT 0,
  last_subject TEXT NULL,
  last_snippet TEXT NULL,
  last_email_message_id UUID NULL REFERENCES email_message(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','merged')),
  suggested_contact_id UUID NULL REFERENCES person(id) ON DELETE SET NULL,
  source_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  hints_json JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, hat_id, email_norm)
);

CREATE INDEX IF NOT EXISTS idx_contact_candidate_tenant_hat_status
  ON contact_candidate (tenant_id, hat_id, status, outbound_count DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_contact_candidate_tenant_user
  ON contact_candidate (tenant_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS email_contact_link (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email_message_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
  link_role TEXT NOT NULL CHECK (link_role IN ('from','to','cc','bcc')),
  link_source TEXT NOT NULL DEFAULT 'exact_contact_point',
  confidence NUMERIC(5,4) NOT NULL DEFAULT 0.9000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, email_message_id, contact_id, link_role)
);

CREATE INDEX IF NOT EXISTS idx_email_contact_link_contact
  ON email_contact_link (tenant_id, contact_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_contact_link_email_message
  ON email_contact_link (tenant_id, email_message_id, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_email_contact_link_email_message;
DROP INDEX IF EXISTS idx_email_contact_link_contact;
DROP TABLE IF EXISTS email_contact_link;

DROP INDEX IF EXISTS idx_contact_candidate_tenant_user;
DROP INDEX IF EXISTS idx_contact_candidate_tenant_hat_status;
DROP TABLE IF EXISTS contact_candidate;
`
