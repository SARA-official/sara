-- Company News watch rules, tenant-wide subject findings, and per-user dispositions.
-- Scheduling stays owned by AutomationService; this schema only binds rules and run provenance.

SET LOCAL lock_timeout = '2s';

-- Composite references preserve tenant identity for the new bindings.
CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_tenant_id_id
  ON public.automation (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_run_tenant_id_id
  ON public.automation_run (tenant_id, id);

CREATE TABLE public.company_watch_rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  automation_id uuid,
  query_terms text[] NOT NULL DEFAULT ARRAY[]::text[],
  regions text[] NOT NULL DEFAULT ARRAY[]::text[],
  source_kinds text[] NOT NULL DEFAULT ARRAY['web', 'communication']::text[],
  relevance_threshold text NOT NULL DEFAULT 'relevant',
  schedule_cron text NOT NULL DEFAULT '0 6 * * *',
  schedule_timezone text NOT NULL DEFAULT 'Europe/Vienna',
  is_enabled boolean NOT NULL DEFAULT false,
  created_by_kind text NOT NULL,
  created_by_user_profile_id uuid,
  created_by_agent_id uuid,
  enabled_by_user_profile_id uuid,
  enabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_watch_rule_subject_type_check
    CHECK (subject_type IN ('company', 'contact')),
  CONSTRAINT company_watch_rule_terms_check
    CHECK (cardinality(query_terms) > 0),
  CONSTRAINT company_watch_rule_sources_check
    CHECK (
      cardinality(source_kinds) > 0
      AND source_kinds <@ ARRAY['web', 'communication']::text[]
    ),
  CONSTRAINT company_watch_rule_relevance_check
    CHECK (relevance_threshold IN ('all', 'relevant', 'plan')),
  CONSTRAINT company_watch_rule_creator_kind_check
    CHECK (created_by_kind IN ('user', 'agent')),
  CONSTRAINT company_watch_rule_creator_shape_check
    CHECK (
      (created_by_kind = 'user' AND created_by_agent_id IS NULL)
      OR (created_by_kind = 'agent' AND created_by_user_profile_id IS NULL)
    ),
  CONSTRAINT company_watch_rule_enable_shape_check
    CHECK (
      (is_enabled = false AND enabled_at IS NULL)
      OR (is_enabled = true AND automation_id IS NOT NULL AND enabled_at IS NOT NULL)
    ),
  CONSTRAINT company_watch_rule_automation_tenant_fkey
    FOREIGN KEY (tenant_id, automation_id)
    REFERENCES public.automation (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT company_watch_rule_created_by_user_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (created_by_user_profile_id),
  CONSTRAINT company_watch_rule_created_by_agent_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_agent_id)
    REFERENCES public.agent (tenant_id, id)
    ON DELETE SET NULL (created_by_agent_id),
  CONSTRAINT company_watch_rule_enabled_by_user_tenant_fkey
    FOREIGN KEY (tenant_id, enabled_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (enabled_by_user_profile_id),
  CONSTRAINT company_watch_rule_tenant_id_id_unique
    UNIQUE (tenant_id, id),
  CONSTRAINT company_watch_rule_subject_unique
    UNIQUE (tenant_id, subject_type, subject_id)
);

ALTER TABLE public.company_watch_rule OWNER TO sara_migration_admin;
ALTER TABLE public.company_watch_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_watch_rule FORCE ROW LEVEL SECURITY;

CREATE POLICY company_watch_rule_sara_app_tenant
  ON public.company_watch_rule
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_watch_rule TO sara_app;
REVOKE ALL ON TABLE public.company_watch_rule FROM PUBLIC;

CREATE TABLE public.company_news_finding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  watch_rule_id uuid NOT NULL,
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  automation_run_id uuid,
  created_by_agent_id uuid,
  source_kind text NOT NULL,
  source_key text NOT NULL,
  source_revision_sha256 text NOT NULL,
  source_url text,
  source_message_id uuid,
  source_label text,
  source_published_at timestamptz,
  title text NOT NULL,
  summary text NOT NULL,
  relevance text NOT NULL,
  provenance_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  coverage_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_news_finding_subject_type_check
    CHECK (subject_type IN ('company', 'contact')),
  CONSTRAINT company_news_finding_source_kind_check
    CHECK (source_kind IN ('web', 'communication')),
  CONSTRAINT company_news_finding_source_shape_check
    CHECK (
      (source_kind = 'web' AND source_url IS NOT NULL AND source_message_id IS NULL)
      OR (source_kind = 'communication' AND source_url IS NULL)
    ),
  CONSTRAINT company_news_finding_source_revision_check
    CHECK (source_revision_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT company_news_finding_source_key_check
    CHECK (char_length(btrim(source_key)) BETWEEN 1 AND 2000),
  CONSTRAINT company_news_finding_relevance_check
    CHECK (relevance IN ('relevant', 'plan')),
  CONSTRAINT company_news_finding_watch_rule_tenant_fkey
    FOREIGN KEY (tenant_id, watch_rule_id)
    REFERENCES public.company_watch_rule (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_news_finding_automation_run_tenant_fkey
    FOREIGN KEY (tenant_id, automation_run_id)
    REFERENCES public.automation_run (tenant_id, id)
    ON DELETE SET NULL (automation_run_id),
  CONSTRAINT company_news_finding_agent_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_agent_id)
    REFERENCES public.agent (tenant_id, id)
    ON DELETE SET NULL (created_by_agent_id),
  CONSTRAINT company_news_finding_message_tenant_fkey
    FOREIGN KEY (tenant_id, source_message_id)
    REFERENCES public.email_message (tenant_id, id)
    ON DELETE SET NULL (source_message_id),
  CONSTRAINT company_news_finding_tenant_id_id_unique
    UNIQUE (tenant_id, id),
  CONSTRAINT company_news_finding_source_revision_unique
    UNIQUE (
      tenant_id,
      subject_type,
      subject_id,
      source_kind,
      source_key,
      source_revision_sha256
    )
);

ALTER TABLE public.company_news_finding OWNER TO sara_migration_admin;
ALTER TABLE public.company_news_finding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_news_finding FORCE ROW LEVEL SECURITY;

CREATE INDEX company_news_finding_subject_created_idx
  ON public.company_news_finding
  (tenant_id, subject_type, subject_id, created_at DESC, id DESC);
CREATE INDEX company_news_finding_subject_kind_created_idx
  ON public.company_news_finding
  (tenant_id, subject_type, subject_id, source_kind, created_at DESC, id DESC);
CREATE POLICY company_news_finding_sara_app_tenant
  ON public.company_news_finding
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT ON TABLE public.company_news_finding TO sara_app;
REVOKE ALL ON TABLE public.company_news_finding FROM PUBLIC;

CREATE TABLE public.company_news_finding_disposition (
  tenant_id uuid NOT NULL,
  finding_id uuid NOT NULL,
  user_profile_id uuid NOT NULL,
  state text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_news_finding_disposition_state_check
    CHECK (state IN ('saved', 'not_relevant')),
  CONSTRAINT company_news_finding_disposition_pkey
    PRIMARY KEY (tenant_id, finding_id, user_profile_id),
  CONSTRAINT company_news_finding_disposition_finding_tenant_fkey
    FOREIGN KEY (tenant_id, finding_id)
    REFERENCES public.company_news_finding (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_news_finding_disposition_user_tenant_fkey
    FOREIGN KEY (tenant_id, user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE CASCADE
);

ALTER TABLE public.company_news_finding_disposition OWNER TO sara_migration_admin;
ALTER TABLE public.company_news_finding_disposition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_news_finding_disposition FORCE ROW LEVEL SECURITY;

CREATE POLICY company_news_finding_disposition_sara_app_tenant
  ON public.company_news_finding_disposition
  FOR ALL TO sara_app
  USING (
    public.app_can_access_tenant(tenant_id)
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles profile
      WHERE profile.tenant_id = company_news_finding_disposition.tenant_id
        AND profile.id = company_news_finding_disposition.user_profile_id
        AND profile.user_id = public.app_current_user_id()
    )
  )
  WITH CHECK (
    public.app_can_access_tenant(tenant_id)
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles profile
      WHERE profile.tenant_id = company_news_finding_disposition.tenant_id
        AND profile.id = company_news_finding_disposition.user_profile_id
        AND profile.user_id = public.app_current_user_id()
    )
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_news_finding_disposition TO sara_app;
REVOKE ALL ON TABLE public.company_news_finding_disposition FROM PUBLIC;

COMMENT ON TABLE public.company_watch_rule IS
  'Subject-shaped company News watch configuration. Rules are created disabled; only a user may enable a bound Automation.';
COMMENT ON TABLE public.company_news_finding IS
  'Tenant-wide subject-shaped News findings with stable canonical web or message provenance.';
COMMENT ON TABLE public.company_news_finding_disposition IS
  'Per-user Saved or Not relevant state for either web or own-communication News findings.';
