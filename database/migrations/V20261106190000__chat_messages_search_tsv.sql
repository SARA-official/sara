-- 1.16 V6: chat_messages.search_tsv (generated word vector), partial GIN, withheld-object probe index. One table rewrite; applied in an announced quiet window before the reader ships.
-- One chat_messages rewrite; install in the announced quiet window before reader code.
-- Source text, table owners (sara_migration_admin), grants, RLS and policies stay unchanged.
-- Functions are invokers, with execution only for the existing runtime/migration roles.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '120s';

CREATE FUNCTION public.immutable_unaccent(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

-- PostgreSQL limits a tsvector to 1 MiB. Oversized messages must remain writable/readable.
-- An empty word vector is disclosed by the reader; source text and semantic index survive.
CREATE FUNCTION public.chat_search_tsv(text) RETURNS tsvector
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN to_tsvector('simple'::regconfig, public.immutable_unaccent($1));
EXCEPTION WHEN program_limit_exceeded THEN
  RETURN ''::tsvector;
END
$$;
REVOKE ALL ON FUNCTION public.immutable_unaccent(text), public.chat_search_tsv(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.immutable_unaccent(text), public.chat_search_tsv(text) TO sara_app, sara_migration_admin;

ALTER TABLE public.chat_messages ADD COLUMN search_tsv tsvector
  GENERATED ALWAYS AS (public.chat_search_tsv(content)) STORED;
CREATE INDEX chat_messages_search_tsv_idx ON public.chat_messages USING gin (search_tsv)
  WHERE role IN ('user','assistant') AND semantic_type='plain' AND deleted_at IS NULL
    AND superseded_by_message_id IS NULL AND ai_context_enabled AND length(content)>0;
CREATE INDEX object_ref_withheld_chat_idx ON public.object_ref (tenant_id,object_type,object_id)
  WHERE object_type IN ('chat_message','chat_thread') AND (deleted_at IS NOT NULL OR no_ai_usage);
