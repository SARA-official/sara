-- A generation is an actor-specific derivative, never a grant.
-- The empty term holds the manifest. Other entries are independent word lists.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.development_topic_candidate_set (
  tenant_id uuid NOT NULL, workspace_key uuid NOT NULL,
  reader_id uuid NOT NULL, tenant_role text NOT NULL, audience text NOT NULL,
  term text COLLATE "C" NOT NULL,
  source_revision bigint NOT NULL, policy_revision bigint NOT NULL, built_revision bigint NOT NULL,
  next_boundary timestamptz, format_version integer NOT NULL,
  item_count bigint NOT NULL, body bytea NOT NULL, checksum bytea NOT NULL,
  dirty uuid[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, workspace_key, reader_id, tenant_role, audience, term)
);
ALTER TABLE public.development_topic_candidate_set ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.development_topic_candidate_set FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.development_topic_candidate_set FROM PUBLIC, anon, authenticated, service_role, sara_app;
CREATE POLICY topic_maintenance ON public.development_topic_candidate_set
  TO sara_migration_admin USING (true) WITH CHECK (true);

-- Check live membership even if the request arrived over an already open connection.
CREATE FUNCTION public.development_topic_reader() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $reader$
  SELECT public.app_current_tenant_id() = '00000000-0000-4000-8000-000000000001'::uuid
    AND NOT public.app_is_platform_admin() AND EXISTS (
    SELECT FROM public.user_roles r JOIN public.user_profiles p USING (tenant_id,user_id)
    WHERE r.tenant_id = public.app_current_tenant_id() AND r.user_id = public.app_current_user_id()
      AND r.role = public.app_current_tenant_role() AND p.is_active
  )
$reader$;
REVOKE ALL ON FUNCTION public.development_topic_reader() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.development_topic_reader() TO sara_app;
-- A source change advances one manifest per audience, not every term ever
-- asked for. Read its generation once for RLS, without recursive table policy
-- evaluation. No candidate identity or payload leaves this function.
CREATE FUNCTION public.development_topic_generation() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $generation$
  SELECT c.built_revision
  FROM public.development_topic_candidate_set c
  JOIN public.knowledge_delivery_revision r USING (tenant_id,workspace_key,source_revision,policy_revision)
  WHERE public.development_topic_reader() AND c.tenant_id=public.app_current_tenant_id()
    AND c.workspace_key='00000000-0000-0000-0000-000000000000'
    AND c.reader_id=public.app_current_user_id() AND c.tenant_role=public.app_current_tenant_role()
    AND c.audience=current_setting('app.development_topic_audience',true) AND c.term=''
    AND c.format_version=1 AND r.format_version=1 AND r.index_revision=r.source_revision
    AND (cardinality(c.dirty)=0 OR NOT EXISTS (
      SELECT FROM public.atomic_unit_blocked_unit_set_v1() b
      WHERE b.tenant_id=c.tenant_id AND b.workspace_key=c.workspace_key AND b.unit_id=ANY(c.dirty)))
    AND r.next_validity_change_at IS NOT DISTINCT FROM c.next_boundary
    AND (c.next_boundary IS NULL OR c.next_boundary>statement_timestamp())
$generation$;
REVOKE ALL ON FUNCTION public.development_topic_generation() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.development_topic_generation() TO sara_app;
CREATE POLICY topic_reader ON public.development_topic_candidate_set FOR SELECT TO sara_app USING (
  tenant_id=(SELECT public.app_current_tenant_id()) AND reader_id=(SELECT public.app_current_user_id())
  AND workspace_key='00000000-0000-0000-0000-000000000000'
  AND tenant_role=(SELECT public.app_current_tenant_role()) AND format_version=1
  AND audience=current_setting('app.development_topic_audience',true)
  AND built_revision >= (SELECT public.development_topic_generation())
  AND (cardinality(dirty)=0 OR NOT EXISTS (
    SELECT FROM unnest(dirty) AS pending(id) WHERE NOT EXISTS (
      SELECT FROM public.atomic_unit u WHERE u.id=pending.id AND u.tenant_id=development_topic_candidate_set.tenant_id
        AND u.workspace_key=development_topic_candidate_set.workspace_key
    )
  ))
);
GRANT SELECT ON public.development_topic_candidate_set TO sara_app;

-- Serialize publication with S59 writes. The reader has already closed its
-- repeatable-read transaction. A losing build cannot advance the generation.
CREATE FUNCTION public.publish_development_topic_set(
  expected_source bigint, expected_policy bigint, entries jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $publish$
DECLARE
  scope public.knowledge_delivery_revision%ROWTYPE;
  audience_key text := current_setting('app.development_topic_audience',true);
BEGIN
  IF NOT coalesce(public.development_topic_reader(),false) OR coalesce(audience_key,'')='' THEN RETURN false; END IF;
  SELECT * INTO scope FROM public.knowledge_delivery_revision r
    WHERE tenant_id = public.app_current_tenant_id() AND workspace_key = '00000000-0000-0000-0000-000000000000'
      AND r.source_revision = expected_source AND r.policy_revision = expected_policy
      AND r.format_version = 1 AND r.index_revision = r.source_revision
      AND (r.next_validity_change_at IS NULL OR r.next_validity_change_at > clock_timestamp())
    FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.development_topic_candidate_set AS target
    (tenant_id,workspace_key,reader_id,tenant_role,audience,term,source_revision,policy_revision,
     built_revision,next_boundary,format_version,item_count,body,checksum)
  SELECT scope.tenant_id, scope.workspace_key, public.app_current_user_id(), public.app_current_tenant_role(),
    audience_key, e.term, expected_source, expected_policy, expected_source, scope.next_validity_change_at, 1,
    e.n, decode(e.data,'base64'), sha256(decode(e.data,'base64'))
  FROM jsonb_to_recordset(entries) e(term text,n bigint,data text)
  ORDER BY e.term COLLATE "C"
  ON CONFLICT (tenant_id,workspace_key,reader_id,tenant_role,audience,term) DO UPDATE SET
    source_revision=excluded.source_revision, policy_revision=excluded.policy_revision,
    built_revision=excluded.built_revision,next_boundary=excluded.next_boundary,format_version=1,item_count=excluded.item_count,
    body=excluded.body,checksum=excluded.checksum,dirty='{}'
  WHERE target.source_revision <= expected_source;
  RETURN true;
END
$publish$;
REVOKE ALL ON FUNCTION public.publish_development_topic_set(bigint,bigint,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_development_topic_set(bigint,bigint,jsonb) TO sara_app;

-- AFTER the corresponding knowledge_delivery_* statement trigger. Only carry
-- forward adjacent revisions. A missing transition, a policy change outside
-- these local dependencies or an expired window leaves the old rows invisible.
CREATE FUNCTION public.development_topic_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $delta$
DECLARE
  units text;
  changes text;
  change record;
  affected_ids uuid[];
  previous_tenant text := current_setting('app.tenant_id',true);
BEGIN
  IF TG_TABLE_NAME='object_ref' THEN
    -- FK-backed dependants of existing identities include evidence and
    -- provenance. A new per-unit policy can also target an existing head.
    units := CASE WHEN TG_OP='INSERT' THEN 'CASE WHEN object_type=''atomic_unit'' THEN object_id END'
                  ELSE 'unnest(ARRAY[id,CASE WHEN object_type=''atomic_unit'' THEN object_id END])' END;
  ELSIF TG_TABLE_NAME='atomic_unit' THEN
    -- Deleted or reclassified identities cannot be scoped by the current label.
    IF TG_OP='DELETE' THEN RETURN NULL; END IF;
    IF TG_OP='UPDATE' THEN
      IF EXISTS (SELECT FROM old_rows o FULL JOIN new_rows n USING(tenant_id,id)
        WHERE o.label_key IS DISTINCT FROM n.label_key) THEN RETURN NULL; END IF;
    END IF;
    units := 'id';
  ELSIF TG_TABLE_NAME='atomic_unit_head' THEN
    units := 'current_unit_id';
    IF TG_OP <> 'DELETE' THEN
      IF EXISTS (SELECT FROM new_rows WHERE exposure_state='contested') THEN RETURN NULL; END IF;
    END IF;
    IF TG_OP <> 'INSERT' THEN
      IF EXISTS (SELECT FROM old_rows WHERE exposure_state='contested') THEN RETURN NULL; END IF;
    END IF;
  ELSIF TG_TABLE_NAME='atomic_unit_transition' THEN
    units := 'unnest(ARRAY[unit_id,superseding_unit_id,prior_head_unit_id,new_head_unit_id])';
  ELSIF TG_TABLE_NAME='atomic_unit_supersession_note' THEN
    units := 'unnest(ARRAY[unit_id,decision_unit_id])';
  ELSE
    units := 'unit_id';
  END IF;
  changes := concat_ws(' UNION ALL ',
    CASE WHEN TG_OP <> 'INSERT' THEN format('SELECT tenant_id,%s AS id FROM old_rows',units) END,
    CASE WHEN TG_OP <> 'DELETE' THEN format('SELECT tenant_id,%s AS id FROM new_rows',units) END);
  FOR change IN EXECUTE 'SELECT tenant_id,array_remove(array_agg(DISTINCT id),NULL) ids FROM (' ||
      changes || ') s GROUP BY tenant_id ORDER BY tenant_id' LOOP
    IF NOT EXISTS (SELECT FROM public.development_topic_candidate_set WHERE tenant_id=change.tenant_id AND term='') THEN
      CONTINUE;
    END IF;
    PERFORM set_config('app.tenant_id',change.tenant_id::text,true);
    affected_ids := change.ids;
    IF TG_TABLE_NAME='object_ref' AND TG_OP <> 'INSERT' THEN
      SELECT ARRAY(
        SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id=change.tenant_id AND u.id=ANY(change.ids)
        UNION SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id=change.tenant_id
          AND (u.subject_object_ref_id=ANY(change.ids) OR u.primary_scope_object_ref_id=ANY(change.ids)
               OR u.value_object_ref_id=ANY(change.ids))
        UNION SELECT d.unit_id FROM public.atomic_unit_derivation_source d
          WHERE d.tenant_id=change.tenant_id AND d.source_object_ref_id=ANY(change.ids)
        UNION SELECT e.unit_id FROM public.atomic_unit_evidence e
          WHERE e.tenant_id=change.tenant_id AND e.evidence_object_ref_id=ANY(change.ids)
      ) INTO affected_ids;
    END IF;
    IF cardinality(affected_ids)>0 THEN
      SELECT ARRAY(SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id=change.tenant_id
        AND u.id=ANY(affected_ids) AND u.label_key IN ('dev.rule','dev.issue','dev.decision','dev.finding'))
        INTO affected_ids;
    END IF;
    PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);
    UPDATE public.development_topic_candidate_set c
    SET source_revision=r.source_revision,policy_revision=r.policy_revision,
        next_boundary=r.next_validity_change_at,
        dirty=CASE WHEN cardinality(affected_ids)=0 THEN c.dirty
          ELSE ARRAY(SELECT DISTINCT x FROM unnest(c.dirty || affected_ids) x) END
    FROM public.knowledge_delivery_revision r
    WHERE c.term='' AND r.tenant_id=change.tenant_id AND r.tenant_id=c.tenant_id AND r.workspace_key=c.workspace_key
      AND c.source_revision+1=r.source_revision AND r.index_revision=r.source_revision
      AND c.format_version=1 AND r.format_version=1
      AND (c.next_boundary IS NULL OR c.next_boundary>statement_timestamp());
  END LOOP;
  RETURN NULL;
END
$delta$;
REVOKE ALL ON FUNCTION public.development_topic_delta() FROM PUBLIC, anon, authenticated, service_role, sara_app;
DO $triggers$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['atomic_unit','atomic_unit_derivation_source','atomic_unit_evidence',
    'atomic_unit_head','atomic_unit_transition','atomic_unit_assessment','atomic_unit_trash',
    'atomic_unit_supersession_note','atomic_unit_object_link','object_ref'] LOOP
    EXECUTE format('CREATE TRIGGER topic_delta_insert AFTER INSERT ON public.%I
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.development_topic_delta()',rel);
    EXECUTE format('CREATE TRIGGER topic_delta_update AFTER UPDATE ON public.%I
        REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.development_topic_delta()',rel);
    EXECUTE format('CREATE TRIGGER topic_delta_delete AFTER DELETE ON public.%I
        REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.development_topic_delta()',rel);
  END LOOP;
END
$triggers$;

-- A parsed compound can explain a word that is not its literal prefix.
CREATE INDEX atomic_unit_dev_vocabulary_simple_idx ON public.atomic_unit_dev_vocabulary
  USING gin (to_tsvector('pg_catalog.simple'::regconfig,lexeme));

-- Derive the per-word signals from the live v4 dictionary and postings. As in
-- atomic_unit_dev_lexical_counts_v2 the blocked complement applies even here.
-- No raw vocabulary, text or unrequested document identity crosses this boundary.
CREATE FUNCTION public.development_topic_signals(words text[], candidates uuid[])
RETURNS TABLE(term text, unit_id uuid, operand text, flags integer, positions integer, similarity double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $signals$
WITH scope AS MATERIALIZED (
  SELECT public.app_current_tenant_id() tenant_id,'00000000-0000-0000-0000-000000000000'::uuid workspace_key
  WHERE public.development_topic_reader() AND current_setting('app.development_topic_audience',true) =
    encode(sha256(convert_to(current_setting('app.development_topic_role',true),'UTF8')),'hex')
), admitted AS MATERIALIZED (
  SELECT u.id FROM scope s JOIN public.atomic_unit u USING(tenant_id,workspace_key)
  JOIN public.object_ref r ON r.tenant_id=s.tenant_id AND r.id=u.subject_object_ref_id
  WHERE u.id=ANY(candidates) AND u.label_key IN ('dev.rule','dev.issue','dev.decision','dev.finding')
    AND r.object_type IN ('dev_topic','dev_file','dev_card') AND NOT r.no_ai_usage AND r.deleted_at IS NULL
    AND r.work_capture_owner_id IS NULL AND r.visibility_scope IN ('tenant','scope')
    AND NOT EXISTS (SELECT FROM public.object_ref policy WHERE policy.tenant_id=s.tenant_id
      AND policy.object_type='atomic_unit' AND policy.object_id=u.id AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL
        OR (policy.visibility_scope <> 'tenant' AND policy.owner_user_id IS DISTINCT FROM public.app_current_user_id())))
    AND (u.qualifiers_json #>> '{fields,kind}' IS DISTINCT FROM 'rolenote'
      OR u.qualifiers_json #>> '{fields,rule_key}' IS NULL
      OR split_part(u.qualifiers_json #>> '{fields,rule_key}','/',1) IN ('alle','*',
        current_setting('app.development_topic_role',true),split_part(current_setting('app.development_topic_role',true),':',1)))
    AND u.value_ciphertext IS NULL AND u.qualifiers_ciphertext IS NULL
    AND (u.tenant_id,u.workspace_key,u.id) NOT IN (
      SELECT b.tenant_id,b.workspace_key,b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b)
), parsed AS MATERIALIZED (
  SELECT w,to_tsquery('german',quote_literal(w)) de,to_tsquery('english',quote_literal(w)) en,
    to_tsquery('simple',quote_literal(w)||':*') prefix
  FROM unnest(words) t(w)
), tokens AS MATERIALIZED (
  SELECT t.*, ARRAY(SELECT (tsvector_to_array(x[1]::tsvector))[1] FROM regexp_matches(t.de::text,$$'(?:[^']|'')*'$$,'g') x) AS de_stems,
    ARRAY(SELECT (tsvector_to_array(x[1]::tsvector))[1] FROM regexp_matches(t.en::text,$$'(?:[^']|'')*'$$,'g') x) AS en_stems
  FROM parsed t
), matches AS MATERIALIZED (
  SELECT t.w,v.lexeme,
    (v.lexeme=t.w)::int + 2*starts_with(v.lexeme,t.w)::int +
    4*(array_to_tsvector(v.german_stems) @@ t.de)::int +
    8*(array_to_tsvector(v.english_stems) @@ t.en)::int +
    16*(to_tsvector('simple',v.lexeme) @@ t.prefix)::int +
    32*(to_tsquery('simple',quote_literal(v.lexeme))::text<>quote_literal(v.lexeme))::int AS bits,
    CASE WHEN v.lexeme OPERATOR(public.%>) t.w THEN public.word_similarity(t.w,v.lexeme) ELSE 0 END AS sim
  FROM scope s CROSS JOIN tokens t CROSS JOIN LATERAL (
    SELECT d.* FROM public.atomic_unit_dev_vocabulary d
    WHERE d.tenant_id=s.tenant_id AND d.workspace_key=s.workspace_key AND (
      (d.lexeme>=t.w COLLATE "C" AND d.lexeme<(t.w||chr(1114111)) COLLATE "C")
      OR to_tsvector('simple',d.lexeme) @@ t.prefix
      OR d.lexeme OPERATOR(public.%>) t.w
      OR d.german_stems && t.de_stems
      OR d.english_stems && t.en_stems
    ) OFFSET 0
  ) v
)
SELECT m.w,l.unit_id,encode(sha256(convert_to(m.lexeme,'UTF8')),'hex'),
  m.bits+64*l.has_last_position::int,l.position_count,m.sim::double precision
FROM scope s CROSS JOIN matches m CROSS JOIN LATERAL (
  SELECT p.unit_id,p.position_count,p.has_last_position FROM public.atomic_unit_dev_lexeme p
  WHERE p.tenant_id=s.tenant_id AND p.workspace_key=s.workspace_key AND p.lexeme=m.lexeme OFFSET 0
) l JOIN admitted a ON a.id=l.unit_id WHERE m.bits<>0 OR m.sim>0
$signals$;
REVOKE ALL ON FUNCTION public.development_topic_signals(text[],uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.development_topic_signals(text[],uuid[]) TO sara_app;
