SET LOCAL lock_timeout = '2s';

-- (decided 2026-12-29): in a new workspace people may take back their own statements from day one.
-- The existing narrow policy does that: `wiki-item-actions-own-chat-statement-v1` permits withdrawal and
-- restoration only, and the server proves under lock that every source is the actor's own message in the
-- actor's own private chat. Nothing shared is released: no workspace subject, no shared notes of SARA.
-- Existing workspaces are not changed.

-- The table forces row security for its owner too. The owner may add exactly these rows and nothing else.
CREATE POLICY own_statement_release_insert ON public.atomic_unit_au7_governance_decision
  FOR INSERT TO sara_migration_admin
  WITH CHECK (decision_revision = 'wiki-item-actions-own-chat-statement-v1' AND decided_by = 'policy'
    AND object_family IN ('contact', 'initiative', 'company', 'user', 'chat_thread', 'email_thread')
    AND label_key ~ '^(chat|person|user)\.[a-z_]+$');
-- The function has to see that a workspace is still being created.
CREATE POLICY tenant_in_creation_read ON public.tenant
  FOR SELECT TO sara_migration_admin USING (status = 'provisioning');

CREATE FUNCTION public.release_own_statement_withdrawal_v1(p_tenant_id uuid, p_labels text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $release$
DECLARE released integer;
BEGIN
  -- Compares the login, so no session setting and no ordinary application connection passes.
  IF NOT public.app_is_platform_admin() THEN
    RAISE EXCEPTION 'OWN_STATEMENT_RELEASE_PLATFORM_ONLY' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = p_tenant_id AND status = 'provisioning') THEN
    RAISE EXCEPTION 'OWN_STATEMENT_RELEASE_NEW_TENANT_ONLY' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.atomic_unit_au7_governance_decision (tenant_id, consumer_id, object_family, profile_id, label_key,
    source_class, capability_id, capability_version, stage, enabled, decision_revision, evidence_hash, allowed_operations, decided_by)
  SELECT p_tenant_id, 'object-wiki', family, 'object_wiki.v1', label, 'current-policy-visible-lineage', 'semantics.wiki.edit', '1.0.0',
    'default', true, 'wiki-item-actions-own-chat-statement-v1',
    encode(sha256(convert_to(concat_ws('|', 'SARA-281 owner decision 2026-12-29', p_tenant_id, family, label), 'UTF8')), 'hex'),
    ARRAY['governed_update'], 'policy'
  FROM unnest(ARRAY['contact', 'initiative', 'company', 'user', 'chat_thread', 'email_thread']) AS family
  CROSS JOIN (SELECT DISTINCT unnest(p_labels) AS label) AS labels;
  GET DIAGNOSTICS released = ROW_COUNT;
  RETURN released;
END
$release$;
ALTER FUNCTION public.release_own_statement_withdrawal_v1(uuid, text[]) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.release_own_statement_withdrawal_v1(uuid, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.release_own_statement_withdrawal_v1(uuid, text[]) TO sara_app;
