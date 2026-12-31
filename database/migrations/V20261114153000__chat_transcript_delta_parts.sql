-- New checkpoints only: no metadata fill, generated column, trigger, or old-row rewrite.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE sara_migration_admin;

CREATE TABLE public.chat_transcript_part (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  sha256 text NOT NULL,
  body_text text NOT NULL,
  PRIMARY KEY (tenant_id, sha256),
  CONSTRAINT chat_transcript_part_hash CHECK (
    sha256 = encode(sha256(convert_to(body_text, 'UTF8')), 'hex')),
  CONSTRAINT chat_transcript_part_json CHECK (body_text::jsonb IS NOT NULL)
);
ALTER TABLE public.chat_transcript_part OWNER TO sara_migration_admin;
ALTER TABLE public.chat_transcript_part ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_transcript_part FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.chat_transcript_part TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.chat_transcript_part FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.chat_transcript_part TO sara_app;

ALTER TABLE public.agent_session_context_block ADD COLUMN previous_block_id uuid;
ALTER TABLE public.agent_session_context_block
  ADD CONSTRAINT chat_transcript_previous_block_fk FOREIGN KEY (previous_block_id)
    REFERENCES public.agent_session_context_block(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID,
  ADD CONSTRAINT chat_transcript_previous_not_self CHECK (
    previous_block_id IS NULL OR (block_type = 'chat_sent_transcript' AND previous_block_id <> id)) NOT VALID;
CREATE INDEX idx_chat_transcript_previous_block
  ON public.agent_session_context_block (previous_block_id) WHERE previous_block_id IS NOT NULL;

COMMENT ON TABLE public.chat_transcript_part IS
  'Immutable tenant-scoped JSON parts of logical Chat transcripts, addressed by SHA-256 of exact UTF-8 JSON bytes. No provider wire changes.';
COMMENT ON COLUMN public.agent_session_context_block.previous_block_id IS
  'Immutable logical transcript delta predecessor; materializer also verifies tenant/session/type/hash. The deferred FK prevents committing deletion of a still-referenced base; S5 must preserve or rebase the whole dependent chain before archive removal.';
