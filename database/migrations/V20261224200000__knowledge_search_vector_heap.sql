-- Full search vectors get their own heap, two per page, in unit order.
-- They were stored out of line in knowledge_search_projection. Such values are fetched one page
-- at a time, about 2,400 for each search, and the same search took 0.4 s cached and 9 s cold.
-- Ranking, row order, signatures, owner and grants do not change, so the previous Hot release
-- keeps calling the same function and writing the same projection.
SET LOCAL ROLE sara_migration_admin;
-- The exclusive lock below queues every new search behind the oldest open one. Give up and retry instead.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.knowledge_search_vector (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  actor_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  kind text NOT NULL,
  ordinal integer NOT NULL,
  embedding public.halfvec(1536) NOT NULL
);
-- Inline storage is the point of this table.
ALTER TABLE public.knowledge_search_vector ALTER COLUMN embedding SET STORAGE PLAIN;
ALTER TABLE public.knowledge_search_vector ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_search_vector FROM PUBLIC,anon,authenticated,service_role,sara_app;
CREATE POLICY scoped_search ON public.knowledge_search_vector TO sara_migration_admin USING (
  (tenant_id,workspace_key,actor_id) IN (SELECT * FROM public.knowledge_search_actor())
);

-- The projection stays the only thing its preparation writes. Same transaction, same actor scope.
CREATE FUNCTION public.knowledge_search_vector_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $sync$
BEGIN
  IF NEW.embedding IS NULL THEN
    DELETE FROM public.knowledge_search_vector v
    WHERE (v.tenant_id,v.workspace_key,v.actor_id,v.unit_id,v.kind,v.ordinal)
      =(NEW.tenant_id,NEW.workspace_key,NEW.actor_id,NEW.unit_id,NEW.kind,NEW.ordinal);
  ELSE
    INSERT INTO public.knowledge_search_vector
    VALUES (NEW.tenant_id,NEW.workspace_key,NEW.actor_id,NEW.unit_id,NEW.kind,NEW.ordinal,NEW.embedding)
    ON CONFLICT (tenant_id,workspace_key,actor_id,unit_id,kind,ordinal) DO UPDATE SET embedding=excluded.embedding;
  END IF;
  RETURN NULL;
END
$sync$;
REVOKE ALL ON FUNCTION public.knowledge_search_vector_sync() FROM PUBLIC,anon,authenticated,service_role,sara_app;
CREATE TRIGGER knowledge_search_vector_sync AFTER INSERT OR UPDATE OF embedding
  ON public.knowledge_search_projection FOR EACH ROW EXECUTE FUNCTION public.knowledge_search_vector_sync();

-- The copy spans every actor. Only the owner can lift its own scope, for this transaction alone.
ALTER TABLE public.knowledge_search_projection NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.knowledge_search_vector
SELECT tenant_id,workspace_key,actor_id,unit_id,kind,ordinal,embedding
FROM public.knowledge_search_projection WHERE embedding IS NOT NULL
ORDER BY tenant_id,workspace_key,actor_id,unit_id,kind,ordinal;
ALTER TABLE public.knowledge_search_vector ADD CONSTRAINT knowledge_search_vector_pkey
  PRIMARY KEY (tenant_id,workspace_key,actor_id,unit_id,kind,ordinal);
ALTER TABLE public.knowledge_search_vector ADD CONSTRAINT knowledge_search_vector_projection
  FOREIGN KEY (tenant_id,workspace_key,actor_id,unit_id,kind,ordinal)
  REFERENCES public.knowledge_search_projection ON DELETE CASCADE;
ALTER TABLE public.knowledge_search_projection FORCE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_vector FORCE ROW LEVEL SECURITY;
ANALYZE public.knowledge_search_vector;

CREATE OR REPLACE FUNCTION public.knowledge_search_candidate_pass(
  p_development boolean, p_coarse public.halfvec[], p_full public.halfvec[],
  p_context_coarse public.halfvec, p_context_full public.halfvec, p_words uuid[], p_prefixes uuid[]
) RETURNS TABLE (
  id uuid, chunk_id uuid, embedding_id uuid, prepared boolean, passage boolean,
  matches integer, prepared_at timestamptz, slot bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET enable_indexscan = off AS $search$
  WITH actor AS MATERIALIZED (
    SELECT * FROM public.knowledge_search_actor()
  ), compact AS MATERIALIZED (
    SELECT e.unit_id, e.kind, e.ordinal, e.coarse IS NOT NULL AS passage,
      e.label_key, e.run_note, e.prepared_at, e.chunk_id, e.embedding_id,
      CASE WHEN e.coarse IS NOT NULL AND p_coarse[1] IS NOT NULL AND p_full[1] IS NOT NULL THEN
        (e.coarse <=> p_coarse[1])
        + CASE WHEN cardinality(p_coarse)>2 THEN
            (SELECT min(e.coarse <=> part) FROM unnest(p_coarse[2:13]) v(part))
          ELSE 0 END
        + CASE WHEN e.kind<>'part' THEN 0 WHEN cardinality(p_coarse)>2 THEN 0.04 ELSE 0.02 END
      END AS direct_distance,
      CASE WHEN e.coarse IS NOT NULL AND p_context_coarse IS NOT NULL AND p_context_full IS NOT NULL THEN
        (e.coarse <=> p_context_coarse) + CASE WHEN e.kind='part' THEN 0.02 ELSE 0 END
      END AS context_distance
    FROM actor a JOIN public.knowledge_search_projection e USING (tenant_id,workspace_key,actor_id)
    WHERE e.development=p_development AND e.kind IN ('text','part','question')
  ), channels AS (
    SELECT * FROM (VALUES
      (1, false, false, p_coarse[1], p_full), (2, true, false, p_coarse[1], p_full),
      (3, false, true, p_context_coarse, ARRAY[p_context_full]),
      (4, true, true, p_context_coarse, ARRAY[p_context_full])
    ) q(lane, questions, prior, coarse, full_vectors)
    WHERE q.coarse IS NOT NULL AND q.full_vectors[1] IS NOT NULL
  ), shortlist AS MATERIALIZED (
    SELECT q.lane, nearest.unit_id, nearest.kind, nearest.ordinal
    FROM channels q CROSS JOIN LATERAL (
      SELECT e.unit_id, e.kind, e.ordinal
      FROM compact e
      WHERE (e.kind='question')=q.questions AND e.passage
      ORDER BY CASE WHEN q.prior THEN e.context_distance ELSE e.direct_distance END,
        e.unit_id, e.kind, e.ordinal
      LIMIT 600
    ) nearest
  ), dense AS (
    SELECT s.lane, s.unit_id, min((e.embedding <=> q.full_vectors[1])
      + CASE WHEN cardinality(q.full_vectors)>2 THEN
          (SELECT min(e.embedding <=> part) FROM unnest(q.full_vectors[2:13]) v(part))
        ELSE 0 END
      + CASE WHEN s.kind<>'part' THEN 0 WHEN cardinality(q.full_vectors)>2 THEN 0.04 ELSE 0.02 END) AS distance
    FROM shortlist s JOIN channels q ON q.lane=s.lane
    -- One bitmap scan for all lanes. Its heap pages are read ahead together. A probe per
    -- shortlisted vector waited for each page in turn, seconds whenever the cache was cold.
    JOIN public.knowledge_search_vector e
      ON (e.unit_id,e.kind,e.ordinal)=(s.unit_id,s.kind,s.ordinal)
    WHERE e.tenant_id=(SELECT a.tenant_id FROM actor a) AND e.workspace_key=(SELECT a.workspace_key FROM actor a)
      AND e.actor_id=(SELECT a.actor_id FROM actor a)
      AND e.unit_id=ANY(ARRAY(SELECT DISTINCT unit_id FROM shortlist))
    GROUP BY s.lane, s.unit_id
  ), ballot AS (
    SELECT lane, unit_id, row_number() OVER (PARTITION BY lane ORDER BY distance,unit_id) AS rank FROM dense
    UNION ALL SELECT 5, w.id, w.rank FROM unnest(p_words) WITH ORDINALITY AS w(id,rank)
    UNION ALL SELECT 6, p.id, p.rank FROM unnest(p_prefixes) WITH ORDINALITY AS p(id,rank)
  ), fused AS MATERIALIZED (
    SELECT b.unit_id, sum((ARRAY[3,2,1.5,0.9,1,0.5]::float8[])[lane] / (60+rank) ORDER BY lane) AS score,
      min(1000*lane + rank) AS first_rank
    FROM ballot b WHERE rank<=200 GROUP BY b.unit_id ORDER BY score DESC, first_rank LIMIT 260
  ), selected AS MATERIALIZED (
    SELECT e.unit_id, e.chunk_id, e.embedding_id, e.passage,
      f.score, f.first_rank, f.score * CASE WHEN e.run_note THEN 0.8 ELSE 1 END
        * CASE e.label_key WHEN 'chat.open_question' THEN 0.6 WHEN 'email.open_question' THEN 0.8
          WHEN 'dev.decision' THEN 0.7 WHEN 'dev.finding' THEN 0.7 ELSE 1 END AS adjusted
    FROM fused f JOIN compact e USING (unit_id)
    WHERE e.kind='text' AND e.ordinal=0
    ORDER BY adjusted DESC, f.score DESC, f.first_rank LIMIT 144
  ), summary AS (
    SELECT max(c.prepared_at) AS prepared_at, least(144, (SELECT count(*)::int FROM fused)) AS matches
    FROM compact c WHERE c.kind='text' AND c.ordinal=0
  )
  SELECT s.unit_id, s.chunk_id, s.embedding_id,
    coalesce(s.unit_id IN (SELECT c.unit_id FROM compact c WHERE c.kind='question' AND c.passage), false),
    s.passage,
    summary.matches, summary.prepared_at,
    row_number() OVER (ORDER BY s.adjusted DESC, s.score DESC, s.first_rank)
  FROM actor CROSS JOIN summary LEFT JOIN selected s ON true;
$search$;
