-- Keep public web deduplication tenant-wide while private communication findings deduplicate only
-- inside the exact server-derived mailbox authority that may read them.

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.company_news_finding
  DROP CONSTRAINT company_news_finding_source_revision_unique;

CREATE UNIQUE INDEX company_news_finding_web_source_revision_unique
  ON public.company_news_finding (
    tenant_id,
    subject_type,
    subject_id,
    source_kind,
    source_key,
    source_revision_sha256
  )
  WHERE source_kind = 'web';

CREATE UNIQUE INDEX company_news_finding_communication_source_revision_unique
  ON public.company_news_finding (
    tenant_id,
    subject_type,
    subject_id,
    source_kind,
    source_key,
    source_revision_sha256,
    source_user_profile_id,
    source_account_id
  )
  WHERE source_kind = 'communication'
    AND source_user_profile_id IS NOT NULL
    AND source_account_id IS NOT NULL;
