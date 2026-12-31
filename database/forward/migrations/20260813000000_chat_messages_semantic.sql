-- 1A.1 chat_messages semantic message contract.
--
-- Additive and idempotent. The four columns give chat a machine-readable
-- contract so the frontend never infers state from English text. Allowed
-- semantic_type values are enforced in packages/contracts/src/chat-contract.ts,
-- deliberately NOT by a database CHECK: a text/varchar `CHECK (col IN (...))`
-- is not deparse-stable and breaks the Database-v2 restore proof.
--
-- No index is created. Pre-existing rows read 'plain' through the column
-- default; no content-based backfill is performed, because pattern-matching
-- English prefixes would bake today's coupling into the database permanently.

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS semantic_type text NOT NULL DEFAULT 'plain',
  ADD COLUMN IF NOT EXISTS message_key text,
  ADD COLUMN IF NOT EXISTS message_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS superseded_by_message_id uuid;

-- guarded FK
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_messages_superseded_by_message_id_fkey') THEN
    ALTER TABLE public.chat_messages
      ADD CONSTRAINT chat_messages_superseded_by_message_id_fkey
      FOREIGN KEY (superseded_by_message_id) REFERENCES public.chat_messages(id) ON DELETE SET NULL;
  END IF;
END $$;
