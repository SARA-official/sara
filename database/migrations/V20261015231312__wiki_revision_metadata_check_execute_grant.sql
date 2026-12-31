-- object_wiki_revision_error_json_check calls public.sara_wiki_operational_metadata_v1, but EXECUTE
-- was revoked from sara_app when the table was created. Every revision insert by Core therefore
-- failed with "permission denied for function" (measured on Demo 2026-10-16 when the wiki item
-- actions Korrigieren/Bestätigen/Zurückziehen were first enabled). The function is a pure check
-- helper over its arguments; the writing role must be able to evaluate it.
SET LOCAL lock_timeout = '2s';

GRANT EXECUTE ON FUNCTION public.sara_wiki_operational_metadata_v1(jsonb, integer) TO sara_app;
