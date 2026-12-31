/**
 * Migration: Email Sender Policy + Suggestion Tables
 *
 * Adds tenant-level sender allow/deny policy and AI suggestion queue
 * to short-circuit expensive spam/AI processing for known low-value senders.
 */

export const up = `
CREATE TABLE IF NOT EXISTS email_sender_policy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  sender_email_norm TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('allow', 'deny', 'review')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_suggested', 'system')),
  reason TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, sender_email_norm)
);

CREATE INDEX IF NOT EXISTS idx_email_sender_policy_tenant_action
  ON email_sender_policy (tenant_id, action, is_active, updated_at DESC);

CREATE TABLE IF NOT EXISTS email_sender_policy_suggestion (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email_message_id UUID REFERENCES email_message(id) ON DELETE SET NULL,
  sender_email_norm TEXT NOT NULL,
  sender_display TEXT,
  subject TEXT,
  snippet TEXT,
  ai_category TEXT,
  ai_intent TEXT,
  ai_confidence DOUBLE PRECISION,
  ai_reasoning TEXT,
  suggested_action TEXT NOT NULL DEFAULT 'deny' CHECK (suggested_action IN ('deny', 'review')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by UUID,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_sender_policy_suggestion_tenant_status
  ON email_sender_policy_suggestion (tenant_id, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_sender_policy_suggestion_pending_unique
  ON email_sender_policy_suggestion (tenant_id, sender_email_norm)
  WHERE status = 'pending';
`

export const down = `
DROP INDEX IF EXISTS idx_email_sender_policy_suggestion_pending_unique;
DROP INDEX IF EXISTS idx_email_sender_policy_suggestion_tenant_status;
DROP TABLE IF EXISTS email_sender_policy_suggestion;

DROP INDEX IF EXISTS idx_email_sender_policy_tenant_action;
DROP TABLE IF EXISTS email_sender_policy;
`
