-- The projection belongs to one actor. These two functions disclose only ranked
-- candidate pointers and coverage. Live unit and source checks precede any use.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION public.knowledge_search_words(
  p_development boolean, p_words text[], p_prefixes text[]
) RETURNS TABLE (exact uuid[], prefix uuid[])
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $words$
  WITH actor AS MATERIALIZED (
    SELECT * FROM public.knowledge_search_actor()
  ), requested AS MATERIALIZED (
    SELECT false AS is_prefix, x, quote_literal(x)::tsquery AS query FROM unnest(p_words) t(x)
    UNION ALL SELECT true, x, (quote_literal(x) || ':*')::tsquery FROM unnest(p_prefixes) t(x)
  ), matches AS (
    SELECT r.is_prefix, e.unit_id, e.term_count,
      ln(9001.0 / (count(*) OVER (PARTITION BY r.is_prefix, r.x) + 0.5)) AS weight
    FROM actor a JOIN public.knowledge_search_projection e USING (tenant_id,workspace_key,actor_id)
    JOIN requested r ON e.terms @@ r.query
    WHERE e.development=p_development AND e.kind='text' AND e.ordinal=0
  ), scores AS MATERIALIZED (
    SELECT is_prefix, unit_id, sum(weight / (1 + 1.2 * (0.4 + 0.6 * term_count / 90.0))) AS score
    FROM matches GROUP BY is_prefix, unit_id
  )
  SELECT ARRAY(SELECT unit_id FROM scores WHERE NOT is_prefix ORDER BY score DESC, unit_id LIMIT 100),
         ARRAY(SELECT unit_id FROM scores WHERE is_prefix ORDER BY score DESC, unit_id LIMIT 100)
  FROM actor;
$words$;

REVOKE ALL ON FUNCTION public.knowledge_search_words(boolean,text[],text[])
  FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT EXECUTE ON FUNCTION public.knowledge_search_words(boolean,text[],text[]) TO sara_app;

-- An exact 512-dimensional pass over text/parts and prepared questions, followed
-- by full-dimensional re-scoring. Only split questions have extra sentence votes.
CREATE FUNCTION public.knowledge_search_candidates(
  p_development boolean, p_coarse public.halfvec[], p_full public.halfvec[],
  p_context_coarse public.halfvec, p_context_full public.halfvec, p_words uuid[], p_prefixes uuid[]
) RETURNS TABLE (
  id uuid, chunk_id uuid, embedding_id uuid, prepared boolean, passage boolean,
  matches integer, prepared_at timestamptz, slot bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $search$
  WITH actor AS MATERIALIZED (
    SELECT * FROM public.knowledge_search_actor()
  ), compact AS MATERIALIZED (
    SELECT e.unit_id, e.kind, e.ordinal, e.coarse, e.label_key, e.run_note, e.prepared_at, e.chunk_id, e.embedding_id
    FROM actor a JOIN public.knowledge_search_projection e USING (tenant_id,workspace_key,actor_id)
    WHERE e.development=p_development AND e.kind IN ('text','part','question')
  ), channels AS (
    SELECT * FROM (VALUES
      (1, false, p_coarse, p_full), (2, true, p_coarse, p_full),
      (3, false, ARRAY[p_context_coarse], ARRAY[p_context_full]),
      (4, true, ARRAY[p_context_coarse], ARRAY[p_context_full])
    ) q(lane, questions, coarse, full_vectors)
    WHERE q.coarse[1] IS NOT NULL AND q.full_vectors[1] IS NOT NULL
  ), shortlist AS MATERIALIZED (
    SELECT q.lane, nearest.unit_id, nearest.kind, nearest.ordinal
    FROM channels q CROSS JOIN LATERAL (
      SELECT e.unit_id, e.kind, e.ordinal
      FROM compact e
      WHERE (e.kind='question')=q.questions AND e.coarse IS NOT NULL
      ORDER BY (e.coarse <=> q.coarse[1])
        + CASE WHEN cardinality(q.coarse)>2 THEN
            (SELECT min(e.coarse <=> part) FROM unnest(q.coarse[2:13]) v(part))
          ELSE 0 END
        + CASE WHEN e.kind<>'part' THEN 0 WHEN cardinality(q.coarse)>2 THEN 0.04 ELSE 0.02 END,
        e.unit_id, e.kind, e.ordinal
      LIMIT 600
    ) nearest
  ), dense AS (
    SELECT s.lane, s.unit_id, min((e.embedding <=> q.full_vectors[1])
      + CASE WHEN cardinality(q.full_vectors)>2 THEN
          (SELECT min(e.embedding <=> part) FROM unnest(q.full_vectors[2:13]) v(part))
        ELSE 0 END
      + CASE WHEN e.kind<>'part' THEN 0 WHEN cardinality(q.full_vectors)>2 THEN 0.04 ELSE 0.02 END) AS distance
    FROM shortlist s JOIN channels q ON q.lane=s.lane
    CROSS JOIN actor a
    JOIN public.knowledge_search_projection e ON (e.tenant_id,e.workspace_key,e.actor_id,e.unit_id,e.kind,e.ordinal)
      =(a.tenant_id,a.workspace_key,a.actor_id,s.unit_id,s.kind,s.ordinal)
    WHERE e.development=p_development AND e.embedding IS NOT NULL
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
    SELECT e.unit_id, e.chunk_id, e.embedding_id, e.coarse IS NOT NULL AS passage,
      f.score, f.first_rank, f.score * CASE WHEN e.run_note THEN 0.8 ELSE 1 END
        * CASE e.label_key WHEN 'chat.open_question' THEN 0.6 WHEN 'email.open_question' THEN 0.8 ELSE 1 END AS adjusted
    FROM fused f JOIN compact e USING (unit_id)
    WHERE e.kind='text' AND e.ordinal=0
    ORDER BY adjusted DESC, f.score DESC, f.first_rank LIMIT 144
  ), questions AS (
    SELECT DISTINCT unit_id FROM compact WHERE kind='question' AND coarse IS NOT NULL
  ), summary AS (
    SELECT min(c.prepared_at) AS prepared_at, least(144, (SELECT count(*)::int FROM fused)) AS matches
    FROM compact c WHERE c.kind='text' AND c.ordinal=0
  )
  SELECT s.unit_id, s.chunk_id, s.embedding_id, q.unit_id IS NOT NULL, s.passage,
    summary.matches, summary.prepared_at,
    row_number() OVER (ORDER BY s.adjusted DESC, s.score DESC, s.first_rank)
  FROM actor CROSS JOIN summary LEFT JOIN selected s ON true
  LEFT JOIN questions q ON q.unit_id=s.unit_id;
$search$;

REVOKE ALL ON FUNCTION public.knowledge_search_candidates(boolean,public.halfvec[],public.halfvec[],
  public.halfvec,public.halfvec,uuid[],uuid[]) FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT EXECUTE ON FUNCTION public.knowledge_search_candidates(boolean,public.halfvec[],public.halfvec[],
  public.halfvec,public.halfvec,uuid[],uuid[]) TO sara_app;
