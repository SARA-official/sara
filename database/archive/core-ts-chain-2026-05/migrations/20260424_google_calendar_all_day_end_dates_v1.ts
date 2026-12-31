export const up = `
UPDATE calendar_event
SET
  end_date = GREATEST(start_date, ((raw #>> '{end,date}')::date - INTERVAL '1 day')::date),
  updated_at = NOW()
WHERE source_provider = 'google'
  AND is_all_day = TRUE
  AND deleted_at IS NULL
  AND start_date IS NOT NULL
  AND end_date IS NOT NULL
  AND (raw #>> '{start,date}') ~ '^\\d{4}-\\d{2}-\\d{2}$'
  AND (raw #>> '{end,date}') ~ '^\\d{4}-\\d{2}-\\d{2}$'
  AND start_date = (raw #>> '{start,date}')::date
  AND end_date = (raw #>> '{end,date}')::date
  AND (raw #>> '{end,date}')::date > start_date;
`

export const down = `
-- No safe rollback: adding a day back would corrupt rows already normalized by a later sync.
`
