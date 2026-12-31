-- Keep private communication findings scoped to the enabling user's active mailbox, and add the
-- exact parent indexes needed before findings accumulate. Train 30 remains immutable.

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.company_news_finding
  ADD COLUMN source_user_profile_id uuid,
  ADD COLUMN source_account_id uuid;

ALTER TABLE public.company_news_finding
  ADD CONSTRAINT company_news_finding_source_user_tenant_fkey
    FOREIGN KEY (tenant_id, source_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (source_user_profile_id),
  ADD CONSTRAINT company_news_finding_source_account_tenant_fkey
    FOREIGN KEY (tenant_id, source_account_id)
    REFERENCES public.integration_account (tenant_id, id)
    ON DELETE SET NULL (source_account_id),
  ADD CONSTRAINT company_news_finding_source_owner_shape_check
    CHECK (
      (source_kind = 'web' AND source_user_profile_id IS NULL AND source_account_id IS NULL)
      OR source_kind = 'communication'
    ) NOT VALID;

ALTER TABLE public.company_news_finding
  VALIDATE CONSTRAINT company_news_finding_source_owner_shape_check;

CREATE UNIQUE INDEX uq_company_watch_rule_tenant_id_subject
  ON public.company_watch_rule (tenant_id, id, subject_type, subject_id);

ALTER TABLE public.company_news_finding
  ADD CONSTRAINT company_news_finding_rule_subject_fkey
    FOREIGN KEY (tenant_id, watch_rule_id, subject_type, subject_id)
    REFERENCES public.company_watch_rule (tenant_id, id, subject_type, subject_id)
    ON DELETE CASCADE;

CREATE INDEX company_news_finding_source_message_parent_idx
  ON public.company_news_finding (tenant_id, source_message_id)
  WHERE source_message_id IS NOT NULL;
CREATE INDEX company_news_finding_automation_run_parent_idx
  ON public.company_news_finding (tenant_id, automation_run_id)
  WHERE automation_run_id IS NOT NULL;
CREATE INDEX company_news_finding_created_by_agent_parent_idx
  ON public.company_news_finding (tenant_id, created_by_agent_id)
  WHERE created_by_agent_id IS NOT NULL;
CREATE INDEX company_news_finding_source_user_parent_idx
  ON public.company_news_finding (tenant_id, source_user_profile_id)
  WHERE source_user_profile_id IS NOT NULL;
CREATE INDEX company_news_finding_source_account_parent_idx
  ON public.company_news_finding (tenant_id, source_account_id)
  WHERE source_account_id IS NOT NULL;
CREATE INDEX company_news_finding_disposition_user_parent_idx
  ON public.company_news_finding_disposition (tenant_id, user_profile_id);

DROP POLICY company_news_finding_sara_app_tenant ON public.company_news_finding;

CREATE POLICY company_news_finding_sara_app_select
  ON public.company_news_finding
  FOR SELECT TO sara_app
  USING (
    public.app_can_access_tenant(tenant_id)
    AND (
      source_kind = 'web'
      OR (
        source_kind = 'communication'
        AND source_user_profile_id IS NOT NULL
        AND source_account_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.user_profiles source_profile
          JOIN public.integration_account source_account
            ON source_account.tenant_id = source_profile.tenant_id
           AND source_account.user_id = source_profile.user_id
          WHERE source_profile.tenant_id = company_news_finding.tenant_id
            AND source_profile.id = company_news_finding.source_user_profile_id
            AND source_profile.user_id = public.app_current_user_id()
            AND source_account.id = company_news_finding.source_account_id
            AND source_account.status = 'active'
        )
      )
    )
  );

CREATE POLICY company_news_finding_sara_app_insert
  ON public.company_news_finding
  FOR INSERT TO sara_app
  WITH CHECK (
    public.app_can_access_tenant(tenant_id)
    AND (
      source_kind = 'web'
      OR (
        source_kind = 'communication'
        AND source_user_profile_id IS NOT NULL
        AND source_account_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.user_profiles source_profile
          JOIN public.integration_account source_account
            ON source_account.tenant_id = source_profile.tenant_id
           AND source_account.user_id = source_profile.user_id
          WHERE source_profile.tenant_id = company_news_finding.tenant_id
            AND source_profile.id = company_news_finding.source_user_profile_id
            AND source_profile.user_id = public.app_current_user_id()
            AND source_account.id = company_news_finding.source_account_id
            AND source_account.status = 'active'
        )
      )
    )
  );

COMMENT ON COLUMN public.company_news_finding.source_user_profile_id IS
  'Server-derived mailbox owner for a communication finding. NULL after owner deletion makes the private finding unreadable.';
COMMENT ON COLUMN public.company_news_finding.source_account_id IS
  'Server-derived active integration account for a communication finding. NULL/revoked account makes the private finding unreadable.';
