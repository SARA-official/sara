-- Migration-only access under FORCE RLS, removed in this transaction.
-- No runtime role, grant, policy or existing attribution column changes.
DO $policy$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_profiles','tenant_bootstrap_operation','tenant_invitations',
    'email_message','integration_account','hat_meta','hat_discovery_candidate','audit_activity',
    'automation','contact_email_import_candidate'] LOOP
    EXECUTE format('CREATE POLICY personal_backfill ON public.%I FOR SELECT TO sara_migration_admin USING (true)',t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['email_sender_policy','email_sender_domain_policy','email_sender_policy_suggestion',
    'hat_filter_profile','contact_candidate_suppression','user_settings'] LOOP
    EXECUTE format('CREATE POLICY personal_backfill ON public.%I TO sara_migration_admin USING (true) WITH CHECK (true)',t);
  END LOOP;
END;
$policy$;

-- The accepted owner invitation identifies the founder. Workspaces predating bootstrap
-- record the founding admin in user_profiles.
CREATE TEMP TABLE personal_workspace_owner ON COMMIT DROP AS
SELECT DISTINCT ON (p.tenant_id) p.tenant_id, p.user_id
FROM public.user_profiles p
LEFT JOIN public.tenant_invitations i ON i.tenant_id=p.tenant_id AND i.accepted_by=p.user_id
  AND EXISTS (SELECT 1 FROM public.tenant_bootstrap_operation b
    WHERE b.tenant_id=i.tenant_id AND b.invitation_id=i.id)
WHERE i.id IS NOT NULL OR p.role='admin'
ORDER BY p.tenant_id, (i.id IS NOT NULL) DESC, p.created_at, p.id;

UPDATE public.email_sender_policy_suggestion s
SET user_id=coalesce((
  SELECT coalesce(a.user_id,m.user_id) FROM public.email_message m
  LEFT JOIN public.integration_account a ON a.tenant_id=m.tenant_id AND a.id=m.source_account_id
  WHERE m.tenant_id=s.tenant_id AND m.id=s.email_message_id
), (SELECT o.user_id FROM personal_workspace_owner o WHERE o.tenant_id=s.tenant_id));

-- An approved suggestion is the recorded mail origin of an AI-suggested sender rule.
-- Domain rules have no source message reference in the original schema.
UPDATE public.email_sender_policy p
SET user_id=coalesce(p.created_by, (
  SELECT s.user_id FROM public.email_sender_policy_suggestion s
  WHERE p.source='ai_suggested' AND s.tenant_id=p.tenant_id AND s.sender_email_norm=p.sender_email_norm
    AND s.status='approved' AND s.email_message_id IS NOT NULL
  ORDER BY s.reviewed_at DESC NULLS LAST, s.created_at DESC, s.id DESC LIMIT 1
), (SELECT o.user_id FROM personal_workspace_owner o WHERE o.tenant_id=p.tenant_id));
UPDATE public.email_sender_domain_policy p
SET user_id=coalesce(p.created_by, (SELECT o.user_id FROM personal_workspace_owner o WHERE o.tenant_id=p.tenant_id));

UPDATE public.contact_candidate_suppression s
SET user_id=coalesce((
  SELECT c.user_id FROM public.contact_email_import_candidate c
  WHERE c.tenant_id=s.tenant_id AND c.email_norm=s.email_norm
), s.created_by, (SELECT o.user_id FROM personal_workspace_owner o WHERE o.tenant_id=s.tenant_id));

-- There is no creator column on hats. Look up creation, not an "apply to existing" action.
-- For legacy hats lacking creation records retain the author of the personal settings.
CREATE TEMP TABLE personal_hat_setting ON COMMIT DROP AS
SELECT DISTINCT ON (tenant_id,hat_id,key) tenant_id,hat_id,key,value_json,created_at
FROM public.hat_meta WHERE key IN ('mail.preferences.v1','onboarding.sent_mail_state.v1')
ORDER BY tenant_id,hat_id,key,created_at DESC,id DESC;

CREATE TEMP TABLE personal_hat_owner ON COMMIT DROP AS
WITH relevant AS (
  SELECT tenant_id,hat_id FROM public.hat_filter_profile
  UNION SELECT tenant_id,hat_id FROM personal_hat_setting
)
SELECT h.tenant_id,h.hat_id,coalesce((
  SELECT a.actor_id FROM public.audit_activity a
  WHERE a.tenant_id=h.tenant_id AND a.entity_type IN ('hat','hats') AND a.entity_id=h.hat_id::text
    AND a.action='create' AND a.actor_type='user' AND a.status='success'
  ORDER BY a.created_at,a.id LIMIT 1
), (
  SELECT coalesce(d.applied_by,d.user_id) FROM public.hat_discovery_candidate d
  WHERE d.tenant_id=h.tenant_id AND d.applied_hat_id=h.hat_id AND d.applied_mode IN ('new','private')
  ORDER BY d.applied_at,d.id LIMIT 1
), f.updated_by, (
  SELECT a.created_by FROM personal_hat_setting s JOIN public.automation a
    ON a.tenant_id=s.tenant_id AND a.id::text=s.value_json#>>'{settings,automation_id}'
  WHERE s.tenant_id=h.tenant_id AND s.hat_id=h.hat_id AND s.key='onboarding.sent_mail_state.v1'
), (
  SELECT a.user_id FROM personal_hat_setting s JOIN public.integration_account a
    ON a.tenant_id=s.tenant_id AND a.id::text=s.value_json->>'preferred_integration_account_id'
  WHERE s.tenant_id=h.tenant_id AND s.hat_id=h.hat_id AND s.key='mail.preferences.v1'
), o.user_id) AS user_id
FROM relevant h LEFT JOIN public.hat_filter_profile f USING (tenant_id,hat_id)
LEFT JOIN personal_workspace_owner o ON o.tenant_id=h.tenant_id;

UPDATE public.hat_filter_profile f SET user_id=h.user_id FROM personal_hat_owner h
WHERE h.tenant_id=f.tenant_id AND h.hat_id=f.hat_id;

-- Keep every historical hat_meta version. Only its last effective value was read.
INSERT INTO public.user_settings (tenant_id,user_id,key,value,created_at,updated_at)
SELECT s.tenant_id,h.user_id,'hat.'||s.hat_id::text||'.'||s.key,s.value_json,s.created_at,s.created_at
FROM personal_hat_setting s JOIN personal_hat_owner h USING (tenant_id,hat_id);

DO $policy$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_profiles','tenant_bootstrap_operation','tenant_invitations',
    'email_message','integration_account','hat_meta','hat_discovery_candidate','audit_activity',
    'automation','contact_email_import_candidate','email_sender_policy','email_sender_domain_policy',
    'email_sender_policy_suggestion','hat_filter_profile','contact_candidate_suppression','user_settings'] LOOP
    EXECUTE format('DROP POLICY personal_backfill ON public.%I',t);
  END LOOP;
END;
$policy$;

ALTER TABLE public.email_sender_policy ALTER COLUMN user_id SET NOT NULL,
  DROP CONSTRAINT email_sender_policy_tenant_id_sender_email_norm_key,
  ADD UNIQUE USING INDEX email_sender_policy_person_key;
ALTER TABLE public.email_sender_domain_policy ALTER COLUMN user_id SET NOT NULL,
  DROP CONSTRAINT email_sender_domain_policy_tenant_id_domain_norm_key,
  ADD UNIQUE USING INDEX email_sender_domain_policy_person_key;
ALTER TABLE public.email_sender_policy_suggestion ALTER COLUMN user_id SET NOT NULL;
DROP INDEX public.idx_email_sender_policy_suggestion_pending_unique;
ALTER TABLE public.hat_filter_profile ALTER COLUMN user_id SET NOT NULL;
DROP INDEX public.uq_hat_filter_profile_tenant_hat;
ALTER TABLE public.contact_email_import_candidate
  DROP CONSTRAINT contact_email_import_candidate_tenant_id_email_norm_key,
  ADD UNIQUE USING INDEX contact_email_import_candidate_person_key;
ALTER TABLE public.contact_candidate_suppression ALTER COLUMN user_id SET NOT NULL,
  DROP CONSTRAINT contact_candidate_suppression_pkey,
  ADD PRIMARY KEY USING INDEX contact_candidate_suppression_person_key;
