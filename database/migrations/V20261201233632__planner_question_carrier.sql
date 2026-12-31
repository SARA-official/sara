-- The native Planner question is a keyed, system-authored message with verbatim content.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.chat_messages
  ADD CONSTRAINT chat_messages_agent_message_shape
  CHECK (semantic_type IS DISTINCT FROM 'agent_message' OR (
    role = 'system'
    AND content IS NOT NULL
    AND message_key = 'chat.agent.message'
    AND message_params->>'origin' = 'machine'
    AND message_params->>'author' IN ('planner', 'devmaster')
  ) IS TRUE) NOT VALID;
