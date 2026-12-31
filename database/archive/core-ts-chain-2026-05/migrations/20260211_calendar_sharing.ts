/**
 * Migration: Add Calendar Sharing Tables
 *
 * This migration adds tables for calendar sharing functionality:
 * - calendar_shares - Direct user-to-user calendar sharing
 * - calendar_public_shares - Public share links with tokens
 *
 * Created: 2026-02-11
 */

export const up = `
-- ============================================================
-- Create calendar_shares table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_shares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id TEXT NOT NULL,
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL,
    shared_with_user_id UUID NOT NULL,

    -- Permission level: view, edit, admin
    permission TEXT NOT NULL DEFAULT 'view' CHECK (permission IN ('view', 'edit', 'admin')),

    -- Optional expiration
    expires_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(calendar_id, shared_with_user_id)
);

-- Indexes for calendar_shares
CREATE INDEX IF NOT EXISTS idx_calendar_shares_calendar ON calendar_shares(calendar_id);
CREATE INDEX IF NOT EXISTS idx_calendar_shares_owner ON calendar_shares(owner_id);
CREATE INDEX IF NOT EXISTS idx_calendar_shares_shared_with ON calendar_shares(shared_with_user_id);
CREATE INDEX IF NOT EXISTS idx_calendar_shares_expires ON calendar_shares(expires_at) WHERE expires_at IS NOT NULL;

-- Add comments
COMMENT ON TABLE calendar_shares IS 'Direct sharing of calendars between users';
COMMENT ON COLUMN calendar_shares.calendar_id IS 'Calendar identifier (e.g., "default", "work", "personal")';
COMMENT ON COLUMN calendar_shares.permission IS 'Access level: view, edit, or admin';
COMMENT ON COLUMN calendar_shares.expires_at IS 'Optional expiration date for the share';

-- ============================================================
-- Create calendar_public_shares table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_public_shares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id TEXT NOT NULL,
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL,

    -- Unique token for public access
    share_token TEXT NOT NULL UNIQUE,

    -- Optional expiration
    expires_at TIMESTAMPTZ,

    -- Access tracking
    access_count INTEGER DEFAULT 0,
    last_accessed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_token CHECK (length(share_token) >= 32)
);

-- Indexes for calendar_public_shares
CREATE INDEX IF NOT EXISTS idx_calendar_public_shares_token ON calendar_public_shares(share_token);
CREATE INDEX IF NOT EXISTS idx_calendar_public_shares_calendar ON calendar_public_shares(calendar_id);
CREATE INDEX IF NOT EXISTS idx_calendar_public_shares_expires ON calendar_public_shares(expires_at) WHERE expires_at IS NOT NULL;

-- Add comments
COMMENT ON TABLE calendar_public_shares IS 'Public calendar shares via unique tokens';
COMMENT ON COLUMN calendar_public_shares.share_token IS 'Unique token for public access (like /share/calendar/:token)';
COMMENT ON COLUMN calendar_public_shares.access_count IS 'Number of times the public link has been accessed';
COMMENT ON COLUMN calendar_public_shares.last_accessed_at IS 'Last time the public link was accessed';
`;

export const down = `
-- Drop in reverse order

DROP INDEX IF EXISTS idx_calendar_public_shares_expires;
DROP INDEX IF EXISTS idx_calendar_public_shares_calendar;
DROP INDEX IF EXISTS idx_calendar_public_shares_token;
DROP TABLE IF EXISTS calendar_public_shares;

DROP INDEX IF EXISTS idx_calendar_shares_expires;
DROP INDEX IF EXISTS idx_calendar_shares_shared_with;
DROP INDEX IF EXISTS idx_calendar_shares_owner;
DROP INDEX IF EXISTS idx_calendar_shares_calendar;
DROP TABLE IF EXISTS calendar_shares;
`;
