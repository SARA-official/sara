SET LOCAL lock_timeout = '2s';

ALTER TABLE public.chat_turn ADD COLUMN first_visible_at timestamptz;
COMMENT ON COLUMN public.chat_turn.first_visible_at IS
  'Server persistence time of the first visible assistant row for this turn (including understanding and cards), not provider-token or browser paint time. Set once; no historical backfill.';

-- Assistant rows have several canonical writers (reply, recovery, artifact card). One insert hook
-- records their first visible result without duplicating timestamp writes or changing finalization.
CREATE FUNCTION public.sara_chat_turn_first_visible_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  UPDATE public.chat_turn AS turn
  SET first_visible_at = clock_timestamp()
  WHERE turn.id = NEW.chat_turn_id
    AND turn.thread_id = NEW.thread_id
    AND turn.first_visible_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.chat_threads AS thread
      WHERE thread.id = NEW.thread_id
        AND thread.tenant_id = turn.tenant_id
    );
  RETURN NEW;
END;
$$;

CREATE TRIGGER chat_messages_first_visible_at
AFTER INSERT ON public.chat_messages
FOR EACH ROW
WHEN (
  NEW.role = 'assistant'
  AND NEW.chat_turn_id IS NOT NULL
  AND NEW.superseded_by_message_id IS NULL
  AND (NULLIF(btrim(NEW.content), '') IS NOT NULL OR NEW.message_key IS NOT NULL)
)
EXECUTE FUNCTION public.sara_chat_turn_first_visible_at();
