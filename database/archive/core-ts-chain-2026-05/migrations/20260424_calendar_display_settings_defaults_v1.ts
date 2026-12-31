export const up = `
ALTER TABLE calendar_settings
  ADD COLUMN IF NOT EXISTS time_format TEXT DEFAULT 'auto';

ALTER TABLE calendar_settings
  ALTER COLUMN default_view SET DEFAULT 'month',
  ALTER COLUMN week_start_day SET DEFAULT 1,
  ALTER COLUMN start_hour SET DEFAULT 8,
  ALTER COLUMN end_hour SET DEFAULT 24,
  ALTER COLUMN show_week_numbers SET DEFAULT FALSE;

UPDATE calendar_settings
SET
  default_view = CASE
    WHEN default_view IN ('month', 'week', 'day') THEN default_view
    ELSE 'month'
  END,
  week_start_day = COALESCE(week_start_day, 1),
  start_hour = CASE WHEN start_hour IS NULL OR start_hour = 0 THEN 8 ELSE start_hour END,
  end_hour = COALESCE(end_hour, 24),
  time_format = CASE
    WHEN time_format IN ('auto', '12h', '24h') THEN time_format
    ELSE 'auto'
  END,
  show_week_numbers = COALESCE(show_week_numbers, FALSE),
  updated_at = NOW()
WHERE default_view NOT IN ('month', 'week', 'day')
   OR default_view IS NULL
   OR week_start_day IS NULL
   OR start_hour IS NULL
   OR start_hour = 0
   OR end_hour IS NULL
   OR time_format IS NULL
   OR time_format NOT IN ('auto', '12h', '24h')
   OR show_week_numbers IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_calendar_settings_default_view'
      AND conrelid = 'calendar_settings'::regclass
  ) THEN
    ALTER TABLE calendar_settings
      ADD CONSTRAINT chk_calendar_settings_default_view
      CHECK (default_view IN ('month', 'week', 'day'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_calendar_settings_time_format'
      AND conrelid = 'calendar_settings'::regclass
  ) THEN
    ALTER TABLE calendar_settings
      ADD CONSTRAINT chk_calendar_settings_time_format
      CHECK (time_format IN ('auto', '12h', '24h'));
  END IF;
END $$;
`

export const down = `
ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_calendar_settings_time_format;
ALTER TABLE calendar_settings DROP CONSTRAINT IF EXISTS chk_calendar_settings_default_view;
ALTER TABLE calendar_settings
  ALTER COLUMN week_start_day SET DEFAULT 0,
  ALTER COLUMN start_hour SET DEFAULT 0;
ALTER TABLE calendar_settings DROP COLUMN IF EXISTS time_format;
`
