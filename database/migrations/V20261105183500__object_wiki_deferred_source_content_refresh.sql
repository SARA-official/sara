-- Explicit memory commits can refresh a registered source before a semantic comparison.
-- A content-only object_ref upsert must not hold the tenant Wiki epoch during that provider
-- call or the intervening source/RLS reads. Flush the existing soft refresh at source COMMIT.
-- Keep the separate object_ref admission-change trigger immediate: privacy, no-AI, deletion
-- and account changes still deny admission in the mutating transaction.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

DROP TRIGGER object_wiki_object_ref_content_refresh ON public.object_ref;
CREATE CONSTRAINT TRIGGER object_wiki_object_ref_content_refresh
AFTER UPDATE ON public.object_ref
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (OLD.source_hash IS DISTINCT FROM NEW.source_hash
  OR OLD.source_version IS DISTINCT FROM NEW.source_version)
EXECUTE FUNCTION public.object_wiki_object_ref_content_refresh_v1();
