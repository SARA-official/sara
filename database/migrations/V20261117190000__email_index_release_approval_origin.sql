SET LOCAL lock_timeout = '2s';

-- Only the explicit 200-mail probe bypasses release settings.
ALTER TABLE public.email_index_release
  ADD COLUMN approval_origin text NOT NULL DEFAULT 'settings'
  CONSTRAINT email_index_release_approval_origin_check
    CHECK (approval_origin IN ('settings', 'probe'));
