/**
 * Migration: External Integrations Schema V2
 * Forward-only migration.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'provider_enum') THEN
    CREATE TYPE provider_enum AS ENUM ('sara', 'google', 'microsoft', 'imap');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'product_enum') THEN
    CREATE TYPE product_enum AS ENUM ('mail', 'contacts', 'calendar');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'sync_state_enum') THEN
    CREATE TYPE sync_state_enum AS ENUM ('active', 'pending_push', 'conflict', 'error', 'tombstoned');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'sync_mode_enum') THEN
    CREATE TYPE sync_mode_enum AS ENUM ('full', 'delta');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'calendar_event_status_enum') THEN
    CREATE TYPE calendar_event_status_enum AS ENUM ('confirmed', 'tentative', 'cancelled');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'calendar_visibility_enum') THEN
    CREATE TYPE calendar_visibility_enum AS ENUM ('default', 'public', 'private', 'confidential');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'outbound_send_status_enum') THEN
    CREATE TYPE outbound_send_status_enum AS ENUM ('queued', 'sending', 'sent', 'failed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'dam_ingest_status_enum') THEN
    CREATE TYPE dam_ingest_status_enum AS ENUM ('pending', 'ingesting', 'ready', 'failed', 'skipped');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'attachment_disposition_enum') THEN
    CREATE TYPE attachment_disposition_enum AS ENUM ('attachment', 'inline');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ai_processing_state_enum') THEN
    CREATE TYPE ai_processing_state_enum AS ENUM ('pending', 'processing', 'completed', 'failed', 'skipped');
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS integration_account (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  provider provider_enum NOT NULL,
  account_email TEXT,
  account_label TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  provider_tenant_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'error', 'paused')),
  enabled_products JSONB NOT NULL DEFAULT '{"mail": true, "contacts": true, "calendar": true}'::jsonb,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  delta_cursor JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_full_sync_at TIMESTAMPTZ,
  last_delta_sync_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, provider, provider_account_id)
);
CREATE INDEX IF NOT EXISTS idx_integration_account_lookup ON integration_account(tenant_id, user_id, provider);
DROP TRIGGER IF EXISTS integration_account_set_updated_at ON integration_account;
CREATE TRIGGER integration_account_set_updated_at BEFORE UPDATE ON integration_account FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS integration_secret (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  secret_kind TEXT NOT NULL CHECK (secret_kind IN ('oauth2', 'password', 'app_password')),
  auth_mechanism TEXT,
  secret_ciphertext TEXT NOT NULL,
  scopes TEXT[],
  expires_at TIMESTAMPTZ,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_integration_secret_account ON integration_secret(integration_account_id, secret_kind);
DROP TRIGGER IF EXISTS integration_secret_set_updated_at ON integration_secret;
CREATE TRIGGER integration_secret_set_updated_at BEFORE UPDATE ON integration_secret FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS external_container (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  product product_enum NOT NULL,
  container_type TEXT NOT NULL CHECK (container_type IN ('folder', 'label', 'category', 'calendar', 'group')),
  source_container_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_source_container_id TEXT,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  raw JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, product, source_container_id)
);
CREATE INDEX IF NOT EXISTS idx_external_container_lookup ON external_container(tenant_id, user_id, source_provider, source_account_id, product);
DROP TRIGGER IF EXISTS external_container_set_updated_at ON external_container;
CREATE TRIGGER external_container_set_updated_at BEFORE UPDATE ON external_container FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS external_container_state (
  external_container_id UUID PRIMARY KEY REFERENCES external_container(id) ON DELETE CASCADE,
  uidvalidity BIGINT,
  last_uid BIGINT,
  last_modseq BIGINT,
  last_seen_internaldate TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS external_container_state_set_updated_at ON external_container_state;
CREATE TRIGGER external_container_state_set_updated_at BEFORE UPDATE ON external_container_state FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS sync_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  integration_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  product product_enum NOT NULL,
  mode sync_mode_enum NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  status TEXT CHECK (status IN ('success', 'partial', 'error')),
  counters JSONB NOT NULL DEFAULT '{}'::jsonb,
  error JSONB
);
CREATE INDEX IF NOT EXISTS idx_sync_run_account ON sync_run(integration_account_id, product, started_at DESC);

CREATE TABLE IF NOT EXISTS sync_item (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sync_run_id UUID NOT NULL REFERENCES sync_run(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  source_object_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('upsert', 'delete', 'skip', 'error')),
  error JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sync_item_run ON sync_item(sync_run_id);

CREATE TABLE IF NOT EXISTS email_thread (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  source_object_id TEXT NOT NULL,
  subject_norm TEXT,
  last_message_at TIMESTAMPTZ NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  raw JSONB,
  ai_processing_state ai_processing_state_enum NOT NULL DEFAULT 'pending',
  embedding_version INTEGER,
  ai_summary TEXT,
  ai_action_items JSONB,
  ai_last_processed_at TIMESTAMPTZ,
  ai_error JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, source_object_id)
);
DROP TRIGGER IF EXISTS email_thread_set_updated_at ON email_thread;
CREATE TRIGGER email_thread_set_updated_at BEFORE UPDATE ON email_thread FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS email_message (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  thread_id UUID REFERENCES email_thread(id) ON DELETE SET NULL,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  source_object_id TEXT NOT NULL,
  message_id_header TEXT,
  in_reply_to TEXT,
  "references" TEXT[],
  from_addr JSONB,
  to_addrs JSONB,
  cc_addrs JSONB,
  bcc_addrs JSONB,
  reply_to_addrs JSONB,
  subject TEXT NOT NULL,
  snippet TEXT,
  body_text TEXT,
  body_html TEXT,
  sent_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  direction TEXT CHECK (direction IN ('inbound', 'outbound')),
  flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_headers JSONB,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  raw JSONB,
  ai_processing_state ai_processing_state_enum NOT NULL DEFAULT 'pending',
  embedding_version INTEGER,
  ai_summary TEXT,
  ai_action_items JSONB,
  ai_last_processed_at TIMESTAMPTZ,
  ai_error JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, source_object_id)
);
CREATE INDEX IF NOT EXISTS idx_email_message_lookup ON email_message(tenant_id, user_id, received_at DESC);
DROP TRIGGER IF EXISTS email_message_set_updated_at ON email_message;
CREATE TRIGGER email_message_set_updated_at BEFORE UPDATE ON email_message FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS email_message_container (
  email_message_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  external_container_id UUID NOT NULL REFERENCES external_container(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (email_message_id, external_container_id)
);

CREATE TABLE IF NOT EXISTS email_attachment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  email_message_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  source_object_id TEXT NOT NULL,
  filename TEXT,
  mime_type TEXT,
  size_bytes BIGINT,
  asset_id UUID,
  asset_version_id UUID,
  dam_ingest_status dam_ingest_status_enum NOT NULL DEFAULT 'pending',
  dam_error JSONB,
  is_inline BOOLEAN NOT NULL DEFAULT FALSE,
  content_id TEXT,
  disposition attachment_disposition_enum,
  provider_part_id TEXT,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  raw JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, source_object_id)
);
DROP TRIGGER IF EXISTS email_attachment_set_updated_at ON email_attachment;
CREATE TRIGGER email_attachment_set_updated_at BEFORE UPDATE ON email_attachment FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS email_attachment_source (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  email_attachment_id UUID NOT NULL REFERENCES email_attachment(id) ON DELETE CASCADE,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  provider_message_id TEXT NOT NULL,
  provider_attachment_id TEXT NOT NULL,
  fetch_hint JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email_attachment_id)
);
CREATE INDEX IF NOT EXISTS idx_email_attachment_source_lookup ON email_attachment_source(source_provider, source_account_id, provider_message_id);

CREATE TABLE IF NOT EXISTS outbound_send (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('smtp', 'microsoft', 'google')),
  from_addr JSONB NOT NULL,
  to_addrs JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc_addrs JSONB NOT NULL DEFAULT '[]'::jsonb,
  bcc_addrs JSONB NOT NULL DEFAULT '[]'::jsonb,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  send_status outbound_send_status_enum NOT NULL DEFAULT 'queued',
  last_error JSONB,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  message_id_header TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS outbound_send_set_updated_at ON outbound_send;
CREATE TRIGGER outbound_send_set_updated_at BEFORE UPDATE ON outbound_send FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS external_contact (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  source_object_id TEXT NOT NULL,
  display_name TEXT,
  given_name TEXT,
  family_name TEXT,
  org_name TEXT,
  job_title TEXT,
  emails JSONB,
  phones JSONB,
  addresses JSONB,
  raw JSONB,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  ai_processing_state ai_processing_state_enum NOT NULL DEFAULT 'pending',
  embedding_version INTEGER,
  ai_summary TEXT,
  ai_action_items JSONB,
  ai_last_processed_at TIMESTAMPTZ,
  ai_error JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, source_object_id)
);
DROP TRIGGER IF EXISTS external_contact_set_updated_at ON external_contact;
CREATE TRIGGER external_contact_set_updated_at BEFORE UPDATE ON external_contact FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS contact_point (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('email', 'phone', 'url')),
  value_norm TEXT NOT NULL,
  value_raw TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, type, value_norm)
);

CREATE TABLE IF NOT EXISTS external_contact_point_link (
  external_contact_id UUID NOT NULL REFERENCES external_contact(id) ON DELETE CASCADE,
  contact_point_id UUID NOT NULL REFERENCES contact_point(id) ON DELETE CASCADE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (external_contact_id, contact_point_id)
);

CREATE TABLE IF NOT EXISTS calendar_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  source_provider provider_enum NOT NULL,
  source_account_id UUID NOT NULL REFERENCES integration_account(id) ON DELETE CASCADE,
  source_object_id TEXT NOT NULL,
  ical_uid TEXT,
  calendar_container_id UUID REFERENCES external_container(id) ON DELETE SET NULL,
  title TEXT,
  description TEXT,
  location TEXT,
  is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  start_time TIMESTAMPTZ,
  end_time TIMESTAMPTZ,
  start_date DATE,
  end_date DATE,
  status calendar_event_status_enum NOT NULL DEFAULT 'confirmed',
  visibility calendar_visibility_enum NOT NULL DEFAULT 'default',
  recurrence_rule TEXT,
  recurrence_raw JSONB,
  series_master_source_object_id TEXT,
  recurrence_id TEXT,
  original_start_time TIMESTAMPTZ,
  exdates JSONB,
  is_cancelled_instance BOOLEAN NOT NULL DEFAULT FALSE,
  conference JSONB,
  source_etag TEXT,
  source_last_modified_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  sync_state sync_state_enum NOT NULL DEFAULT 'active',
  raw JSONB,
  ai_processing_state ai_processing_state_enum NOT NULL DEFAULT 'pending',
  embedding_version INTEGER,
  ai_summary TEXT,
  ai_action_items JSONB,
  ai_last_processed_at TIMESTAMPTZ,
  ai_error JSONB,
  UNIQUE (tenant_id, user_id, source_provider, source_account_id, source_object_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_event_range ON calendar_event(tenant_id, user_id, start_time, end_time);
DROP TRIGGER IF EXISTS calendar_event_set_updated_at ON calendar_event;
CREATE TRIGGER calendar_event_set_updated_at BEFORE UPDATE ON calendar_event FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS calendar_attendee (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_event_id UUID NOT NULL REFERENCES calendar_event(id) ON DELETE CASCADE,
  name TEXT,
  email TEXT,
  role TEXT,
  response_status TEXT,
  is_organizer BOOLEAN NOT NULL DEFAULT FALSE,
  is_self BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (calendar_event_id, email)
);

CREATE TABLE IF NOT EXISTS entity_association (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  external_entity_type TEXT NOT NULL CHECK (external_entity_type IN ('email_thread', 'email_message', 'calendar_event', 'external_contact')),
  external_entity_id UUID NOT NULL,
  crm_entity_type TEXT NOT NULL CHECK (crm_entity_type IN ('project', 'task', 'deal', 'ticket', 'contact', 'company')),
  crm_entity_id UUID NOT NULL,
  association_type TEXT NOT NULL CHECK (association_type IN ('manual', 'ai_predicted', 'rule_based')),
  confidence_score DOUBLE PRECISION,
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'system', 'ai')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_entity_association_confidence CHECK (
    (association_type = 'ai_predicted' AND confidence_score IS NOT NULL)
    OR (association_type <> 'ai_predicted' AND confidence_score IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS ai_embedding_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('email_message', 'email_thread', 'calendar_event', 'external_contact', 'crm_entity')),
  entity_id UUID NOT NULL,
  embedding_version INTEGER NOT NULL,
  embedding_provider TEXT NOT NULL CHECK (embedding_provider IN ('openai', 'local', 'other')),
  embedding_model TEXT NOT NULL,
  embedding_dim INTEGER NOT NULL,
  vector_ref TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, entity_type, entity_id, embedding_version)
);

CREATE TABLE IF NOT EXISTS ai_suggestion (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  suggestion_type TEXT NOT NULL CHECK (suggestion_type IN ('association', 'task', 'follow_up', 'priority', 'status_change')),
  source_entity_type TEXT NOT NULL,
  source_entity_id UUID NOT NULL,
  target_entity_type TEXT NOT NULL,
  target_entity_id UUID,
  payload JSONB NOT NULL,
  confidence_score DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'expired')),
  decided_by TEXT CHECK (decided_by IN ('user', 'system', 'ai')),
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS association_rule (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('email_domain', 'keyword', 'calendar_attendee', 'contact_match')),
  rule_definition JSONB NOT NULL,
  target_crm_entity_type TEXT NOT NULL,
  target_crm_entity_id UUID NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Legacy compatibility shims for fresh installs.
CREATE TABLE IF NOT EXISTS integration_credentials (
  tenant_id UUID,
  user_id UUID,
  provider TEXT,
  sync_status TEXT,
  email_sync_enabled BOOLEAN,
  contacts_sync_enabled BOOLEAN,
  calendar_sync_enabled BOOLEAN,
  last_calendar_sync_at TIMESTAMPTZ,
  last_contacts_sync_at TIMESTAMPTZ,
  last_email_sync_at TIMESTAMPTZ,
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  scopes TEXT[],
  token_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id UUID PRIMARY KEY,
  tenant_id UUID,
  user_id UUID,
  provider_id TEXT,
  provider_event_id TEXT,
  calendar_id TEXT,
  title TEXT,
  description TEXT,
  location TEXT,
  all_day BOOLEAN,
  start_time TIMESTAMPTZ,
  end_time TIMESTAMPTZ,
  status TEXT,
  visibility TEXT,
  recurrence_rule TEXT,
  recurrence_exceptions TEXT[],
  conference_data JSONB,
  meeting_url TEXT,
  category TEXT,
  color TEXT,
  bg_color TEXT,
  border_color TEXT,
  drag_bg_color TEXT,
  state TEXT,
  contact_id UUID,
  project_id UUID,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS calendar_attendees (
  id UUID PRIMARY KEY,
  calendar_event_id UUID,
  name TEXT,
  email TEXT,
  response_status TEXT,
  is_organizer BOOLEAN
);

-- Legacy migration: integration credentials -> account + secret
INSERT INTO integration_account (
  tenant_id, user_id, provider, account_email, account_label, provider_account_id,
  status, enabled_products, capabilities, delta_cursor,
  last_full_sync_at, last_delta_sync_at, created_at, updated_at
)
SELECT
  ic.tenant_id,
  ic.user_id,
  CASE
    WHEN ic.provider = 'google' THEN 'google'::provider_enum
    WHEN ic.provider = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ic.provider = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END,
  NULL,
  CONCAT(INITCAP(ic.provider), ' account'),
  CONCAT('legacy:', ic.provider, ':', ic.user_id::text),
  CASE WHEN ic.sync_status IN ('active', 'connected') THEN 'active'
       WHEN ic.sync_status = 'disconnected' THEN 'revoked'
       ELSE 'error' END,
  jsonb_build_object(
    'mail', COALESCE(ic.email_sync_enabled, FALSE),
    'contacts', COALESCE(ic.contacts_sync_enabled, FALSE),
    'calendar', COALESCE(ic.calendar_sync_enabled, FALSE)
  ),
  '{}'::jsonb,
  jsonb_build_object(
    'legacy_last_calendar_sync_at', ic.last_calendar_sync_at,
    'legacy_last_contacts_sync_at', ic.last_contacts_sync_at,
    'legacy_last_email_sync_at', ic.last_email_sync_at
  ),
  NULL,
  GREATEST(ic.last_calendar_sync_at, ic.last_contacts_sync_at, ic.last_email_sync_at),
  COALESCE(ic.created_at, NOW()),
  COALESCE(ic.updated_at, NOW())
FROM integration_credentials ic
ON CONFLICT (tenant_id, user_id, provider, provider_account_id) DO NOTHING;

INSERT INTO integration_secret (
  integration_account_id, secret_kind, auth_mechanism, secret_ciphertext,
  scopes, expires_at, metadata, created_at, updated_at
)
SELECT
  ia.id,
  'oauth2',
  'oauth2',
  ic.access_token_encrypted,
  ic.scopes,
  ic.token_expires_at,
  jsonb_build_object(
    'legacy_format', TRUE,
    'refresh_token_encrypted', ic.refresh_token_encrypted,
    'sync_status', ic.sync_status,
    'last_error', ic.last_error
  ),
  COALESCE(ic.created_at, NOW()),
  COALESCE(ic.updated_at, NOW())
FROM integration_credentials ic
JOIN integration_account ia
  ON ia.tenant_id = ic.tenant_id
  AND ia.user_id = ic.user_id
  AND ia.provider = CASE
    WHEN ic.provider = 'google' THEN 'google'::provider_enum
    WHEN ic.provider = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ic.provider = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END
  AND ia.provider_account_id = CONCAT('legacy:', ic.provider, ':', ic.user_id::text)
WHERE ic.access_token_encrypted IS NOT NULL;

-- Ensure SARA account exists for legacy manual/import events
INSERT INTO integration_account (
  tenant_id, user_id, provider, account_email, account_label, provider_account_id,
  status, enabled_products, capabilities, delta_cursor, created_at, updated_at
)
SELECT DISTINCT
  ce.tenant_id,
  ce.user_id,
  'sara'::provider_enum,
  NULL,
  'SARA Internal',
  CONCAT('sara:', ce.user_id::text),
  'active',
  '{"mail": false, "contacts": false, "calendar": true}'::jsonb,
  '{}'::jsonb,
  '{}'::jsonb,
  NOW(),
  NOW()
FROM calendar_events ce
ON CONFLICT (tenant_id, user_id, provider, provider_account_id) DO NOTHING;

-- Create legacy calendar containers
INSERT INTO external_container (
  tenant_id, user_id, source_provider, source_account_id, product, container_type,
  source_container_id, name, attributes, created_at, updated_at
)
SELECT DISTINCT
  ce.tenant_id,
  ce.user_id,
  CASE
    WHEN ce.provider_id = 'google' THEN 'google'::provider_enum
    WHEN ce.provider_id = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ce.provider_id = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END,
  ia.id,
  'calendar'::product_enum,
  'calendar',
  COALESCE(NULLIF(ce.calendar_id, ''), 'legacy-default'),
  COALESCE(NULLIF(ce.calendar_id, ''), 'legacy-default'),
  '{}'::jsonb,
  COALESCE(ce.created_at, NOW()),
  COALESCE(ce.updated_at, NOW())
FROM calendar_events ce
JOIN integration_account ia
  ON ia.tenant_id = ce.tenant_id
  AND ia.user_id = ce.user_id
  AND ia.provider = CASE
    WHEN ce.provider_id = 'google' THEN 'google'::provider_enum
    WHEN ce.provider_id = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ce.provider_id = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END
  AND (
    (ia.provider = 'sara'::provider_enum AND ia.provider_account_id = CONCAT('sara:', ce.user_id::text))
    OR (ia.provider <> 'sara'::provider_enum AND ia.provider_account_id = CONCAT('legacy:', ce.provider_id, ':', ce.user_id::text))
  )
ON CONFLICT (tenant_id, user_id, source_provider, source_account_id, product, source_container_id) DO NOTHING;

-- Migrate calendar events
INSERT INTO calendar_event (
  id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
  ical_uid, calendar_container_id, title, description, location,
  is_all_day, start_time, end_time, start_date, end_date,
  status, visibility, recurrence_rule, recurrence_raw,
  series_master_source_object_id, recurrence_id, original_start_time, exdates,
  is_cancelled_instance, conference, source_etag, source_last_modified_at,
  ingested_at, created_at, updated_at, deleted_at, sync_state, raw, ai_processing_state
)
SELECT
  ce.id,
  ce.tenant_id,
  ce.user_id,
  CASE
    WHEN ce.provider_id = 'google' THEN 'google'::provider_enum
    WHEN ce.provider_id = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ce.provider_id = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END,
  ia.id,
  ce.provider_event_id,
  NULL,
  ec.id,
  ce.title,
  ce.description,
  ce.location,
  COALESCE(ce.all_day, FALSE),
  CASE WHEN COALESCE(ce.all_day, FALSE) THEN NULL ELSE ce.start_time END,
  CASE WHEN COALESCE(ce.all_day, FALSE) THEN NULL ELSE ce.end_time END,
  CASE WHEN COALESCE(ce.all_day, FALSE) THEN ce.start_time::date ELSE NULL END,
  CASE WHEN COALESCE(ce.all_day, FALSE) THEN ce.end_time::date ELSE NULL END,
  CASE WHEN ce.status = 'tentative' THEN 'tentative'::calendar_event_status_enum
       WHEN ce.status = 'cancelled' THEN 'cancelled'::calendar_event_status_enum
       ELSE 'confirmed'::calendar_event_status_enum END,
  CASE WHEN ce.visibility = 'public' THEN 'public'::calendar_visibility_enum
       WHEN ce.visibility = 'private' THEN 'private'::calendar_visibility_enum
       ELSE 'default'::calendar_visibility_enum END,
  ce.recurrence_rule,
  CASE WHEN ce.recurrence_exceptions IS NULL THEN NULL ELSE to_jsonb(ce.recurrence_exceptions) END,
  NULL,
  NULL,
  NULL,
  NULL,
  FALSE,
  COALESCE(ce.conference_data, '{}'::jsonb) ||
    CASE WHEN ce.meeting_url IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('meeting_url', ce.meeting_url) END,
  NULL,
  NULL,
  COALESCE(ce.created_at, NOW()),
  COALESCE(ce.created_at, NOW()),
  COALESCE(ce.updated_at, NOW()),
  NULL,
  'active'::sync_state_enum,
  jsonb_build_object(
    'legacy', jsonb_build_object(
      'provider_id', ce.provider_id,
      'category', ce.category,
      'color', ce.color,
      'bg_color', ce.bg_color,
      'border_color', ce.border_color,
      'drag_bg_color', ce.drag_bg_color,
      'state', ce.state,
      'calendar_id', ce.calendar_id,
      'contact_id', ce.contact_id,
      'project_id', ce.project_id,
      'meeting_url', ce.meeting_url
    )
  ),
  'skipped'::ai_processing_state_enum
FROM calendar_events ce
JOIN integration_account ia
  ON ia.tenant_id = ce.tenant_id
  AND ia.user_id = ce.user_id
  AND ia.provider = CASE
    WHEN ce.provider_id = 'google' THEN 'google'::provider_enum
    WHEN ce.provider_id = 'microsoft' THEN 'microsoft'::provider_enum
    WHEN ce.provider_id = 'imap' THEN 'imap'::provider_enum
    ELSE 'sara'::provider_enum
  END
  AND (
    (ia.provider = 'sara'::provider_enum AND ia.provider_account_id = CONCAT('sara:', ce.user_id::text))
    OR (ia.provider <> 'sara'::provider_enum AND ia.provider_account_id = CONCAT('legacy:', ce.provider_id, ':', ce.user_id::text))
  )
LEFT JOIN external_container ec
  ON ec.tenant_id = ce.tenant_id
  AND ec.user_id = ce.user_id
  AND ec.source_provider = ia.provider
  AND ec.source_account_id = ia.id
  AND ec.product = 'calendar'::product_enum
  AND ec.source_container_id = COALESCE(NULLIF(ce.calendar_id, ''), 'legacy-default')
ON CONFLICT (tenant_id, user_id, source_provider, source_account_id, source_object_id)
DO UPDATE SET
  title = EXCLUDED.title,
  description = EXCLUDED.description,
  location = EXCLUDED.location,
  is_all_day = EXCLUDED.is_all_day,
  start_time = EXCLUDED.start_time,
  end_time = EXCLUDED.end_time,
  start_date = EXCLUDED.start_date,
  end_date = EXCLUDED.end_date,
  status = EXCLUDED.status,
  visibility = EXCLUDED.visibility,
  recurrence_rule = EXCLUDED.recurrence_rule,
  recurrence_raw = EXCLUDED.recurrence_raw,
  conference = EXCLUDED.conference,
  updated_at = EXCLUDED.updated_at,
  raw = EXCLUDED.raw;

INSERT INTO calendar_attendee (
  id, calendar_event_id, name, email, role, response_status, is_organizer, is_self
)
SELECT
  ca.id,
  ca.calendar_event_id,
  ca.name,
  ca.email,
  NULL,
  ca.response_status,
  COALESCE(ca.is_organizer, FALSE),
  FALSE
FROM calendar_attendees ca
JOIN calendar_event ce ON ce.id = ca.calendar_event_id
ON CONFLICT (calendar_event_id, email)
DO UPDATE SET
  name = EXCLUDED.name,
  response_status = EXCLUDED.response_status,
  is_organizer = EXCLUDED.is_organizer;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'calendar_event_reminders'
  ) THEN
    ALTER TABLE calendar_event_reminders
      DROP CONSTRAINT IF EXISTS calendar_event_reminders_calendar_event_id_fkey;

    ALTER TABLE calendar_event_reminders
      ADD CONSTRAINT calendar_event_reminders_calendar_event_id_fkey
      FOREIGN KEY (calendar_event_id)
      REFERENCES calendar_event(id)
      ON DELETE CASCADE;
  END IF;
END;
$$;

DROP VIEW IF EXISTS calendar_event_categories;
CREATE OR REPLACE VIEW calendar_event_categories AS
SELECT DISTINCT
  COALESCE((raw->'legacy'->>'category'), 'default') AS category,
  (raw->'legacy'->>'color') AS color,
  (raw->'legacy'->>'bg_color') AS bg_color,
  (raw->'legacy'->>'border_color') AS border_color
FROM calendar_event
WHERE COALESCE(raw->'legacy'->>'category', 'default') <> '';

DROP TABLE IF EXISTS calendar_attendees;
DROP TABLE IF EXISTS calendar_events;
DROP TABLE IF EXISTS integration_credentials;
`

export const down = `
SELECT 1;
`
