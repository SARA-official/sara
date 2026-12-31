/**
 * Migration: Create Search & Integrations Tables
 *
 * This migration creates the database schema for:
 * - User search settings (provider selection, API keys)
 * - Integration credentials (Google, Microsoft OAuth tokens)
 * - Calendar events and attendees
 * - Sync jobs tracking
 *
 * Created: 2026-02-06
 */

export const up = `
-- ============================================================
-- User Settings Table (Generic key-value store for user preferences)
-- ============================================================

CREATE TABLE IF NOT EXISTS user_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Settings key (e.g., 'search_provider', 'search_api_key', 'calendar_sync_enabled')
    key TEXT NOT NULL,
    -- Settings value (can be string, number, boolean, or JSON)
    value JSONB NOT NULL,

    -- For sensitive data like API keys, store encrypted value
    is_encrypted BOOLEAN DEFAULT FALSE,
    -- Encrypted values stored here (using pgcrypto)
    value_encrypted TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(tenant_id, user_id, key)
);

-- Indexes for user_settings
CREATE INDEX IF NOT EXISTS idx_user_settings_lookup ON user_settings(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_user_settings_key ON user_settings(tenant_id, key);

-- Trigger for updated_at on user_settings
CREATE OR REPLACE FUNCTION update_user_settings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS user_settings_updated_at ON user_settings;
CREATE TRIGGER user_settings_updated_at
    BEFORE UPDATE ON user_settings
    FOR EACH ROW
    EXECUTE FUNCTION update_user_settings_updated_at();

-- ============================================================
-- Integration Credentials Table (OAuth tokens for external services)
-- ============================================================

CREATE TABLE IF NOT EXISTS integration_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Provider: 'google', 'microsoft', 'brave_search', 'serper', etc.
    provider TEXT NOT NULL,

    -- OAuth tokens (encrypted using pgcrypto)
    access_token_encrypted TEXT NOT NULL,
    refresh_token_encrypted TEXT,
    token_expires_at TIMESTAMPTZ,

    -- Granted OAuth scopes
    scopes TEXT[],

    -- Sync settings
    calendar_sync_enabled BOOLEAN DEFAULT FALSE,
    contacts_sync_enabled BOOLEAN DEFAULT FALSE,
    email_sync_enabled BOOLEAN DEFAULT FALSE,

    -- Last sync timestamps
    last_calendar_sync_at TIMESTAMPTZ,
    last_contacts_sync_at TIMESTAMPTZ,
    last_email_sync_at TIMESTAMPTZ,

    -- Sync status
    sync_status TEXT DEFAULT 'disconnected', -- 'disconnected', 'active', 'error'
    last_error TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(tenant_id, user_id, provider)
);

-- Indexes for integration_credentials
CREATE INDEX IF NOT EXISTS idx_integration_credentials_lookup ON integration_credentials(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_integration_credentials_provider ON integration_credentials(tenant_id, provider);
CREATE INDEX IF NOT EXISTS idx_integration_credentials_sync_status ON integration_credentials(tenant_id, sync_status);

-- Trigger for updated_at on integration_credentials
DROP TRIGGER IF EXISTS integration_credentials_updated_at ON integration_credentials;
CREATE TRIGGER integration_credentials_updated_at
    BEFORE UPDATE ON integration_credentials
    FOR EACH ROW
    EXECUTE FUNCTION update_user_settings_updated_at();

-- ============================================================
-- Calendar Events Table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Provider: 'google', 'microsoft', 'manual'
    provider_id TEXT NOT NULL,
    -- External event ID from provider
    provider_event_id TEXT NOT NULL,

    -- Event details
    title TEXT NOT NULL,
    description TEXT,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    all_day BOOLEAN DEFAULT FALSE,

    -- Location
    location TEXT,
    -- Meeting URL (for online events)
    meeting_url TEXT,
    -- Conference data (JSONB with hangoutLink, entryPoints, etc.)
    conference_data JSONB,

    -- Status
    status TEXT DEFAULT 'confirmed', -- 'confirmed', 'tentative', 'cancelled'

    -- Recurrence
    recurrence_rule TEXT, -- iCal RRULE format
    -- Recurrence exception dates (when specific instances are modified)
    recurrence_exceptions TIMESTAMPTZ[],

    -- Optional: Link to person/project for context
    contact_id UUID REFERENCES person(id) ON DELETE SET NULL,
    project_id UUID REFERENCES project(id) ON DELETE SET NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(tenant_id, provider_id, provider_event_id)
);

-- Indexes for calendar_events
CREATE INDEX IF NOT EXISTS idx_calendar_events_tenant_user ON calendar_events(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_calendar_events_start_time ON calendar_events(start_time);
CREATE INDEX IF NOT EXISTS idx_calendar_events_provider ON calendar_events(tenant_id, provider_id);
CREATE INDEX IF NOT EXISTS idx_calendar_events_person ON calendar_events(contact_id);
CREATE INDEX IF NOT EXISTS idx_calendar_events_project ON calendar_events(project_id);

-- Trigger for updated_at on calendar_events
DROP TRIGGER IF EXISTS calendar_events_updated_at ON calendar_events;
CREATE TRIGGER calendar_events_updated_at
    BEFORE UPDATE ON calendar_events
    FOR EACH ROW
    EXECUTE FUNCTION update_user_settings_updated_at();

-- ============================================================
-- Calendar Attendees Table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_attendees (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_event_id UUID NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,

    -- Optional: Link to person in CRM
    contact_id UUID REFERENCES person(id) ON DELETE SET NULL,

    -- Attendee details
    email TEXT NOT NULL,
    name TEXT,

    -- RSVP status
    response_status TEXT DEFAULT 'needs_action', -- 'accepted', 'declined', 'tentative', 'needs_action'
    is_organizer BOOLEAN DEFAULT FALSE,

    -- Comment (optional response message)
    comment TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(calendar_event_id, email)
);

-- Indexes for calendar_attendees
CREATE INDEX IF NOT EXISTS idx_calendar_attendees_event ON calendar_attendees(calendar_event_id);
CREATE INDEX IF NOT EXISTS idx_calendar_attendees_person ON calendar_attendees(contact_id);
CREATE INDEX IF NOT EXISTS idx_calendar_attendees_email ON calendar_attendees(email);

-- Trigger for updated_at on calendar_attendees
DROP TRIGGER IF EXISTS calendar_attendees_updated_at ON calendar_attendees;
CREATE TRIGGER calendar_attendees_updated_at
    BEFORE UPDATE ON calendar_attendees
    FOR EACH ROW
    EXECUTE FUNCTION update_user_settings_updated_at();

-- ============================================================
-- Sync Jobs Table (Track background sync operations)
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Provider and job type
    provider TEXT NOT NULL, -- 'google', 'microsoft'
    job_type TEXT NOT NULL, -- 'calendar', 'contacts', 'email'

    -- Job status
    status TEXT DEFAULT 'pending', -- 'pending', 'running', 'completed', 'failed', 'cancelled'

    -- Timestamps
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,

    -- Progress tracking
    items_processed INTEGER DEFAULT 0,
    items_total INTEGER DEFAULT 0,
    progress_percentage INTEGER DEFAULT 0, -- 0-100

    -- Error handling
    error_message TEXT,
    error_details JSONB,

    -- Sync metadata
    sync_from TIMESTAMPTZ, -- Start time for incremental sync
    sync_to TIMESTAMPTZ,   -- End time for incremental sync
    sync_token TEXT,       -- Provider's sync token for next incremental sync

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(tenant_id, user_id, provider, job_type)
);

-- Indexes for sync_jobs
CREATE INDEX IF NOT EXISTS idx_sync_jobs_lookup ON sync_jobs(tenant_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_sync_jobs_provider ON sync_jobs(tenant_id, provider, job_type);
CREATE INDEX IF NOT EXISTS idx_sync_jobs_created ON sync_jobs(created_at DESC);

-- Trigger for updated_at on sync_jobs
DROP TRIGGER IF EXISTS sync_jobs_updated_at ON sync_jobs;
CREATE TRIGGER sync_jobs_updated_at
    BEFORE UPDATE ON sync_jobs
    FOR EACH ROW
    EXECUTE FUNCTION update_user_settings_updated_at();

-- ============================================================
-- Enable pgcrypto for encryption (if not already enabled)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================
-- Comments for documentation
-- ============================================================

COMMENT ON TABLE user_settings IS 'Stores user preferences and settings (search provider, API keys, etc.)';
COMMENT ON TABLE integration_credentials IS 'Stores OAuth tokens and sync settings for external integrations (Google, Microsoft, etc.)';
COMMENT ON TABLE calendar_events IS 'Stores calendar events synced from external providers (Google Calendar, Microsoft Outlook, etc.)';
COMMENT ON TABLE calendar_attendees IS 'Stores attendee information for calendar events';
COMMENT ON TABLE sync_jobs IS 'Tracks background sync jobs for external integrations';
`

export const down = `
-- Drop in reverse order of creation

DROP TRIGGER IF EXISTS sync_jobs_updated_at ON sync_jobs;
DROP TRIGGER IF EXISTS calendar_attendees_updated_at ON calendar_attendees;
DROP TRIGGER IF EXISTS calendar_events_updated_at ON calendar_events;
DROP TRIGGER IF EXISTS integration_credentials_updated_at ON integration_credentials;
DROP TRIGGER IF EXISTS user_settings_updated_at ON user_settings;

DROP INDEX IF EXISTS idx_sync_jobs_created;
DROP INDEX IF EXISTS idx_sync_jobs_provider;
DROP INDEX IF EXISTS idx_sync_jobs_lookup;
DROP INDEX IF EXISTS idx_calendar_attendees_email;
DROP INDEX IF EXISTS idx_calendar_attendees_person;
DROP INDEX IF EXISTS idx_calendar_attendees_event;
DROP INDEX IF EXISTS idx_calendar_events_project;
DROP INDEX IF EXISTS idx_calendar_events_person;
DROP INDEX IF EXISTS idx_calendar_events_provider;
DROP INDEX IF EXISTS idx_calendar_events_start_time;
DROP INDEX IF EXISTS idx_calendar_events_tenant_user;
DROP INDEX IF EXISTS idx_integration_credentials_sync_status;
DROP INDEX IF EXISTS idx_integration_credentials_provider;
DROP INDEX IF EXISTS idx_integration_credentials_lookup;
DROP INDEX IF EXISTS idx_user_settings_key;
DROP INDEX IF EXISTS idx_user_settings_lookup;

DROP TABLE IF EXISTS sync_jobs;
DROP TABLE IF EXISTS calendar_attendees;
DROP TABLE IF EXISTS calendar_events;
DROP TABLE IF EXISTS integration_credentials;
DROP TABLE IF EXISTS user_settings;

DROP FUNCTION IF EXISTS update_user_settings_updated_at;
`
