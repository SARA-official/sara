-- Build the new keys before retiring workspace uniqueness.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS email_sender_policy_person_key
  ON public.email_sender_policy (tenant_id, user_id, sender_email_norm);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS email_sender_domain_policy_person_key
  ON public.email_sender_domain_policy (tenant_id, user_id, domain_norm);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS email_sender_suggestion_person_pending
  ON public.email_sender_policy_suggestion (tenant_id, user_id, sender_email_norm) WHERE status = 'pending';
CREATE INDEX CONCURRENTLY IF NOT EXISTS email_sender_suggestion_person_sender
  ON public.email_sender_policy_suggestion (tenant_id, user_id, sender_email_norm);
CREATE INDEX CONCURRENTLY IF NOT EXISTS email_sender_suggestion_person_status
  ON public.email_sender_policy_suggestion (tenant_id, user_id, status, created_at DESC);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS hat_filter_profile_person_key
  ON public.hat_filter_profile (tenant_id, user_id, hat_id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS contact_email_import_candidate_person_key
  ON public.contact_email_import_candidate (tenant_id, user_id, email_norm);
CREATE INDEX CONCURRENTLY IF NOT EXISTS contact_email_import_candidate_person_page
  ON public.contact_email_import_candidate (tenant_id, user_id, status, thread_count DESC, email_norm, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS contact_candidate_suppression_person_key
  ON public.contact_candidate_suppression (tenant_id, user_id, email_norm);
CREATE INDEX CONCURRENTLY IF NOT EXISTS contact_active_channel_person
  ON public.contact_channel_link (tenant_id, contact_point_id, person_id) WHERE valid_to IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS contact_legacy_email_addresses
  ON public.contact USING gin (public.contact_email_addresses_v1(contacts));
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_candidate_governed_operation
  ON public.prepared_memory_candidate (tenant_id, (evidence->>'governed_operation_id'), (evidence->>'governed_action'))
  WHERE evidence->>'governed_operation_id' IS NOT NULL;
