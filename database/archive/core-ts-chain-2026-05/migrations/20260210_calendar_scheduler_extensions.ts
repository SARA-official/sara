/**
 * Migration: Add calendar scheduler fields
 *
 * This migration adds fields to support calendar scheduler features:
 * - Event categories and colors
 * - Event state/visibility
 * - Calendar ID for multi-calendar support
 * - Reminders table
 * - Calendar settings table
 *
 * Created: 2025-02-10
 */

export const up = `
-- ============================================================
-- Add scheduler compatibility fields to calendar_events
-- ============================================================

-- Check and add columns individually to avoid errors if they already exist
DO $$
BEGIN
    -- Event category and colors
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'default';
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS color TEXT;
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS bg_color TEXT;
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS border_color TEXT;
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS drag_bg_color TEXT;

    -- Event state and visibility
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS state TEXT DEFAULT 'busy';
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS visibility TEXT DEFAULT 'default';

    -- Calendar ID for multi-calendar support
    ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS calendar_id TEXT DEFAULT 'default';
END $$;

-- Add comments (use IF EXISTS to avoid errors)
COMMENT ON COLUMN calendar_events.category IS 'Event category for filtering and default color scheme';
COMMENT ON COLUMN calendar_events.color IS 'Custom text/border color (hex)';
COMMENT ON COLUMN calendar_events.bg_color IS 'Custom background color (hex)';
COMMENT ON COLUMN calendar_events.border_color IS 'Custom border color (hex)';
COMMENT ON COLUMN calendar_events.drag_bg_color IS 'Custom background color during drag operation (hex)';
COMMENT ON COLUMN calendar_events.state IS 'Event availability state: busy, free, tentative';
COMMENT ON COLUMN calendar_events.visibility IS 'Event visibility: default, public, private';
COMMENT ON COLUMN calendar_events.calendar_id IS 'Calendar ID for multi-calendar support';

-- Add indexes for new fields
CREATE INDEX IF NOT EXISTS idx_calendar_events_category ON calendar_events(tenant_id, category);
CREATE INDEX IF NOT EXISTS idx_calendar_events_calendar_id ON calendar_events(tenant_id, calendar_id);

-- ============================================================
-- Create calendar_event_reminders table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_event_reminders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_event_id UUID NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Reminder timing (minutes before event)
    minutes_before INTEGER NOT NULL,

    -- Reminder status
    sent_at TIMESTAMPTZ,
    status TEXT DEFAULT 'pending',

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(calendar_event_id, minutes_before)
);

-- Indexes for reminders
CREATE INDEX IF NOT EXISTS idx_calendar_event_reminders_event ON calendar_event_reminders(calendar_event_id);
CREATE INDEX IF NOT EXISTS idx_calendar_event_reminders_user ON calendar_event_reminders(tenant_id, user_id, status);

-- Add comment
COMMENT ON TABLE calendar_event_reminders IS 'Event reminders/notifications for calendar events';
COMMENT ON COLUMN calendar_event_reminders.minutes_before IS 'Minutes before event to send reminder (0, 5, 15, 30, 60, 1440, etc.)';
COMMENT ON COLUMN calendar_event_reminders.status IS 'Reminder status: pending, sent, dismissed';

-- ============================================================
-- Create calendar_settings table
-- ============================================================

CREATE TABLE IF NOT EXISTS calendar_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,

    -- Default view settings
    default_view TEXT DEFAULT 'month',
    week_start_day INTEGER DEFAULT 0,

    -- Display settings
    narrow_weekend BOOLEAN DEFAULT FALSE,
    show_week_numbers BOOLEAN DEFAULT FALSE,
    show_now_indicator BOOLEAN DEFAULT TRUE,
    start_hour INTEGER DEFAULT 0,
    end_hour INTEGER DEFAULT 24,

    -- Timezone
    timezone TEXT DEFAULT 'UTC',

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(tenant_id, user_id)
);

-- Index for settings
CREATE INDEX IF NOT EXISTS idx_calendar_settings_user ON calendar_settings(tenant_id, user_id);

-- Add comments
COMMENT ON TABLE calendar_settings IS 'User-specific calendar display and behavior settings';
COMMENT ON COLUMN calendar_settings.default_view IS 'Default calendar view: month, week, day, 2weeks';
COMMENT ON COLUMN calendar_settings.week_start_day IS 'First day of week: 0 = Sunday, 1 = Monday, etc.';
COMMENT ON COLUMN calendar_settings.narrow_weekend IS 'Reduce width of weekend columns in week/day views';
COMMENT ON COLUMN calendar_settings.show_week_numbers IS 'Show ISO week numbers in month view';
COMMENT ON COLUMN calendar_settings.show_now_indicator IS 'Show current time indicator in week/day views';
COMMENT ON COLUMN calendar_settings.start_hour IS 'Start hour for week/day time grid (0-23)';
COMMENT ON COLUMN calendar_settings.end_hour IS 'End hour for week/day time grid (0-23)';
COMMENT ON COLUMN calendar_settings.timezone IS 'User timezone for calendar display';

-- ============================================================
-- Create trigger for updated_at on new tables
-- ============================================================

CREATE OR REPLACE FUNCTION update_calendar_settings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS calendar_settings_updated_at ON calendar_settings;
CREATE TRIGGER calendar_settings_updated_at
    BEFORE UPDATE ON calendar_settings
    FOR EACH ROW
    EXECUTE FUNCTION update_calendar_settings_updated_at();

-- ============================================================
-- Add check constraints for validation
-- ============================================================

DO $$
BEGIN
    -- Validate week_start_day (0-6)
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_week_start_day'
        AND conrelid = 'calendar_settings'::regclass
    ) THEN
        ALTER TABLE calendar_settings
        ADD CONSTRAINT chk_week_start_day
        CHECK (week_start_day >= 0 AND week_start_day <= 6);
    END IF;

    -- Validate start_hour and end_hour (0-24)
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_start_hour'
        AND conrelid = 'calendar_settings'::regclass
    ) THEN
        ALTER TABLE calendar_settings
        ADD CONSTRAINT chk_start_hour
        CHECK (start_hour >= 0 AND start_hour <= 24);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_end_hour'
        AND conrelid = 'calendar_settings'::regclass
    ) THEN
        ALTER TABLE calendar_settings
        ADD CONSTRAINT chk_end_hour
        CHECK (end_hour >= 0 AND end_hour <= 24);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_hour_range'
        AND conrelid = 'calendar_settings'::regclass
    ) THEN
        ALTER TABLE calendar_settings
        ADD CONSTRAINT chk_hour_range
        CHECK (start_hour < end_hour);
    END IF;

    -- Validate minutes_before (0+)
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_minutes_before'
        AND conrelid = 'calendar_event_reminders'::regclass
    ) THEN
        ALTER TABLE calendar_event_reminders
        ADD CONSTRAINT chk_minutes_before
        CHECK (minutes_before >= 0);
    END IF;
END $$;

-- ============================================================
-- Create default categories view (for easy category lookup)
-- ============================================================

CREATE OR REPLACE VIEW calendar_event_categories AS
SELECT DISTINCT
    category,
    color,
    bg_color,
    border_color
FROM calendar_events
WHERE category IS NOT NULL AND category != 'default'
ORDER BY category;

COMMENT ON VIEW calendar_event_categories IS 'Distinct event categories with their color schemes';
`;

export const down = `
-- Drop in reverse order

DROP VIEW IF EXISTS calendar_event_categories;

DO $$
BEGIN
    ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_hour_range;
    ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_end_hour;
    ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_start_hour;
    ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_week_start_day;
    ALTER TABLE calendar_event_reminders DROP CONSTRAINT IF EXISTS chk_minutes_before;
END $$;

DROP TRIGGER IF EXISTS calendar_settings_updated_at ON calendar_settings;
DROP FUNCTION IF EXISTS update_calendar_settings_updated_at;

DROP INDEX IF EXISTS idx_calendar_settings_user;
DROP TABLE IF EXISTS calendar_settings;

DROP INDEX IF EXISTS idx_calendar_event_reminders_user;
DROP INDEX IF EXISTS idx_calendar_event_reminders_event;
DROP TABLE IF EXISTS calendar_event_reminders;

DROP INDEX IF EXISTS idx_calendar_events_calendar_id;
DROP INDEX IF EXISTS idx_calendar_events_category;

DO $$
BEGIN
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS calendar_id;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS visibility;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS state;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS drag_bg_color;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS border_color;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS bg_color;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS color;
    ALTER TABLE calendar_events DROP COLUMN IF EXISTS category;
END $$;
`;
