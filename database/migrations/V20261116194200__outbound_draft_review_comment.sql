-- B review metadata belongs to the draft, never to the send payload.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.outbound_draft
  ADD COLUMN review_comment text,
  ADD COLUMN review_comment_author text
    CONSTRAINT outbound_draft_review_comment_author_check CHECK (review_comment_author = 'system_b'),
  ADD COLUMN review_comment_at timestamptz;

COMMENT ON COLUMN public.outbound_draft.review_comment IS
  'Internal B review comment. Not message content; excluded from outbound_send.';
