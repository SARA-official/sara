SET LOCAL lock_timeout = '2s';

-- Stored generation ranks existing rows without firing their updated_at triggers,
-- and keeps the rank in sync with every later priority change.
ALTER TABLE public.task ADD COLUMN priority_rank smallint
  GENERATED ALWAYS AS (CASE priority
    WHEN 'urgent' THEN 0
    WHEN 'high' THEN 1
    WHEN 'medium' THEN 2
    WHEN 'low' THEN 3
    ELSE 4
  END) STORED;
