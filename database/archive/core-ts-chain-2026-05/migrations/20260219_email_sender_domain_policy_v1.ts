/**
 * Migration: Email Sender Domain Policy
 *
 * Adds tenant-level domain allow/deny/review policy to support
 * bulk blocking and unblocking of promotional sender domains.
 */

export const up = `
CREATE TABLE IF NOT EXISTS email_sender_domain_policy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  domain_norm TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('allow', 'deny', 'review')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_suggested', 'system')),
  reason TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, domain_norm)
);

CREATE INDEX IF NOT EXISTS idx_email_sender_domain_policy_tenant_action
  ON email_sender_domain_policy (tenant_id, action, is_active, updated_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_email_sender_domain_policy_tenant_action;
DROP TABLE IF EXISTS email_sender_domain_policy;
`
