/**
 * DB-INT-07: Object Intelligence Fields & Relationship Graph v1.
 *
 * Additive schema for canonical object intelligence fields, source provenance,
 * verified snippets, context packs, and the singular evidence-backed object graph.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS object_source (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_role TEXT NOT NULL,
  source_table TEXT,
  source_id UUID,
  source_provider TEXT,
  source_external_id TEXT,
  source_hash TEXT NOT NULL,
  source_version INTEGER NOT NULL DEFAULT 1,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, object_ref_id, source_type, source_role, source_id),
  CONSTRAINT object_source_metadata_object CHECK (jsonb_typeof(metadata_json) = 'object'),
  CONSTRAINT object_source_type_check CHECK (
    source_type IN (
      'domain_row',
      'email_message',
      'email_thread',
      'email_attachment',
      'asset_file',
      'asset_text',
      'pdf_native_text',
      'ocr_text',
      'calendar_provider_event',
      'user_input',
      'ai_output',
      'human_review',
      'provider_payload'
    )
  ),
  CONSTRAINT object_source_role_check CHECK (
    source_role IN (
      'primary',
      'attachment',
      'parent_email',
      'parent_thread',
      'derived_text',
      'ocr_attempt',
      'provider_payload',
      'supporting_context',
      'evidence_source',
      'correction',
      'review'
    )
  )
);

CREATE INDEX IF NOT EXISTS object_source_object_idx
  ON object_source (tenant_id, object_ref_id);
CREATE INDEX IF NOT EXISTS object_source_type_idx
  ON object_source (tenant_id, source_type, source_role);
CREATE INDEX IF NOT EXISTS object_source_source_idx
  ON object_source (tenant_id, source_table, source_id);
CREATE INDEX IF NOT EXISTS object_source_current_idx
  ON object_source (tenant_id, object_ref_id, is_current)
  WHERE is_current = true;

CREATE TABLE IF NOT EXISTS source_text_segment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  object_source_id UUID REFERENCES object_source(id) ON DELETE SET NULL,
  source_text_table TEXT NOT NULL,
  source_text_id UUID NOT NULL,
  segment_type TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  page_number INTEGER,
  section_label TEXT,
  start_char INTEGER,
  end_char INTEGER,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  language TEXT,
  extraction_method TEXT,
  quality_state TEXT NOT NULL DEFAULT 'unknown',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, source_text_table, source_text_id, segment_index),
  CONSTRAINT source_text_segment_type_check CHECK (
    segment_type IN (
      'page',
      'paragraph',
      'line_block',
      'table',
      'header',
      'footer',
      'address_block',
      'payment_block',
      'invoice_table',
      'form_section',
      'signature_block',
      'legal_notice',
      'privacy_notice',
      'unknown'
    )
  ),
  CONSTRAINT source_text_segment_quality_check CHECK (
    quality_state IN ('usable', 'weak', 'noisy', 'failed', 'unknown')
  )
);

CREATE INDEX IF NOT EXISTS source_text_segment_object_idx
  ON source_text_segment (tenant_id, object_ref_id);
CREATE INDEX IF NOT EXISTS source_text_segment_page_idx
  ON source_text_segment (tenant_id, object_ref_id, page_number);
CREATE INDEX IF NOT EXISTS source_text_segment_type_idx
  ON source_text_segment (tenant_id, object_ref_id, segment_type);
CREATE INDEX IF NOT EXISTS source_text_segment_hash_idx
  ON source_text_segment (tenant_id, text_hash);

CREATE TABLE IF NOT EXISTS verified_snippet (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  object_source_id UUID REFERENCES object_source(id) ON DELETE SET NULL,
  source_text_segment_id UUID REFERENCES source_text_segment(id) ON DELETE SET NULL,
  snippet_key TEXT NOT NULL,
  snippet_text TEXT NOT NULL,
  supports_field_keys TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  supports_item_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  supports_relation_candidate_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  locator_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  page_number INTEGER,
  start_char INTEGER,
  end_char INTEGER,
  verification_method TEXT NOT NULL,
  confidence TEXT NOT NULL,
  confidence_score NUMERIC,
  source_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, object_ref_id, snippet_key, source_hash),
  CONSTRAINT verified_snippet_locator_object CHECK (jsonb_typeof(locator_json) = 'object'),
  CONSTRAINT verified_snippet_method_check CHECK (
    verification_method IN ('deterministic', 'prompt_1_verified', 'prompt_2_verified', 'human_reviewed')
  ),
  CONSTRAINT verified_snippet_confidence_check CHECK (confidence IN ('high', 'medium', 'low')),
  CONSTRAINT verified_snippet_score_check CHECK (
    confidence_score IS NULL OR confidence_score BETWEEN 0 AND 100
  )
);

CREATE INDEX IF NOT EXISTS verified_snippet_object_idx
  ON verified_snippet (tenant_id, object_ref_id);
CREATE INDEX IF NOT EXISTS verified_snippet_key_idx
  ON verified_snippet (tenant_id, snippet_key);
CREATE INDEX IF NOT EXISTS verified_snippet_field_keys_gin_idx
  ON verified_snippet USING GIN (supports_field_keys);

CREATE TABLE IF NOT EXISTS object_field_definition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  field_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  description TEXT,
  value_type TEXT NOT NULL,
  field_group TEXT NOT NULL,
  applies_to_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  applies_to_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  aliases TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_core BOOLEAN NOT NULL DEFAULT FALSE,
  is_sensitive BOOLEAN NOT NULL DEFAULT FALSE,
  is_searchable BOOLEAN NOT NULL DEFAULT TRUE,
  is_agent_visible BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_field_definition_value_type_check CHECK (
    value_type IN (
      'string',
      'number',
      'boolean',
      'date',
      'datetime',
      'currency',
      'email',
      'phone',
      'url',
      'iban',
      'bic',
      'vat_id',
      'country_code',
      'object_ref',
      'array',
      'json'
    )
  ),
  CONSTRAINT object_field_definition_examples_array CHECK (jsonb_typeof(examples) = 'array')
);

CREATE INDEX IF NOT EXISTS object_field_definition_group_idx
  ON object_field_definition (field_group);
CREATE INDEX IF NOT EXISTS object_field_definition_object_types_gin_idx
  ON object_field_definition USING GIN (applies_to_object_types);
CREATE INDEX IF NOT EXISTS object_field_definition_aliases_gin_idx
  ON object_field_definition USING GIN (aliases);

CREATE TABLE IF NOT EXISTS object_schema_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_key TEXT NOT NULL UNIQUE,
  object_type TEXT NOT NULL,
  semantic_type TEXT,
  required_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  recommended_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  optional_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  relation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  extraction_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_schema_profile_relation_rules_array CHECK (jsonb_typeof(relation_rules) = 'array'),
  CONSTRAINT object_schema_profile_extraction_rules_object CHECK (jsonb_typeof(extraction_rules) = 'object'),
  CONSTRAINT object_schema_profile_validation_rules_object CHECK (jsonb_typeof(validation_rules) = 'object')
);

CREATE INDEX IF NOT EXISTS object_schema_profile_object_idx
  ON object_schema_profile (object_type, semantic_type);
CREATE INDEX IF NOT EXISTS object_schema_profile_active_idx
  ON object_schema_profile (is_active)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS prepared_object_field (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  metadata_id UUID REFERENCES prepared_object_metadata(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL REFERENCES object_field_definition(field_key),
  field_label TEXT NOT NULL,
  source_label TEXT,
  value_text TEXT,
  value_number NUMERIC,
  value_boolean BOOLEAN,
  value_date DATE,
  value_datetime TIMESTAMPTZ,
  value_json JSONB,
  unit TEXT,
  currency TEXT,
  source_method TEXT NOT NULL,
  confidence TEXT NOT NULL,
  confidence_score NUMERIC,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  verified_snippet_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  source_path TEXT,
  source_page INTEGER,
  source_segment_id UUID REFERENCES source_text_segment(id) ON DELETE SET NULL,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verification_method TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, object_ref_id, field_key, source_method),
  CONSTRAINT prepared_object_field_confidence_check CHECK (confidence IN ('high', 'medium', 'low')),
  CONSTRAINT prepared_object_field_score_check CHECK (
    confidence_score IS NULL OR confidence_score BETWEEN 0 AND 100
  ),
  CONSTRAINT prepared_object_field_evidence_array CHECK (jsonb_typeof(evidence_refs) = 'array'),
  CONSTRAINT prepared_object_field_source_method_check CHECK (
    source_method IN (
      'deterministic',
      'native_metadata',
      'pdf_native',
      'ocr',
      'email_header',
      'email_gate',
      'calendar_provider',
      'user_input',
      'prompt_1',
      'prompt_2',
      'human_review'
    )
  )
);

CREATE INDEX IF NOT EXISTS prepared_object_field_object_idx
  ON prepared_object_field (tenant_id, object_ref_id);
CREATE INDEX IF NOT EXISTS prepared_object_field_key_idx
  ON prepared_object_field (tenant_id, field_key);
CREATE INDEX IF NOT EXISTS prepared_object_field_value_text_idx
  ON prepared_object_field (tenant_id, field_key, value_text)
  WHERE value_text IS NOT NULL;
CREATE INDEX IF NOT EXISTS prepared_object_field_value_number_idx
  ON prepared_object_field (tenant_id, field_key, value_number)
  WHERE value_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS prepared_object_field_value_datetime_idx
  ON prepared_object_field (tenant_id, field_key, value_datetime)
  WHERE value_datetime IS NOT NULL;
CREATE INDEX IF NOT EXISTS prepared_object_field_snippets_gin_idx
  ON prepared_object_field USING GIN (verified_snippet_ids);

CREATE TABLE IF NOT EXISTS relationship_type_definition (
  relationship_type TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  inverse_relationship_type TEXT,
  allowed_source_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_target_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  description TEXT,
  auto_confirm_policy TEXT NOT NULL DEFAULT 'never',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT relationship_type_definition_auto_policy_check CHECK (
    auto_confirm_policy IN ('never', 'deterministic_only', 'high_confidence')
  )
);

CREATE TABLE IF NOT EXISTS object_relationship (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  source_object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  target_object_ref_id UUID NOT NULL REFERENCES object_ref(id) ON DELETE CASCADE,
  relationship_type TEXT NOT NULL REFERENCES relationship_type_definition(relationship_type),
  relationship_label TEXT,
  direction TEXT NOT NULL DEFAULT 'outbound',
  source_method TEXT NOT NULL,
  confidence TEXT NOT NULL,
  confidence_score NUMERIC,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  verified_snippet_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  valid_from TIMESTAMPTZ,
  valid_to TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, source_object_ref_id, target_object_ref_id, relationship_type),
  CONSTRAINT object_relationship_direction_check CHECK (
    direction IN ('outbound', 'inbound', 'bidirectional')
  ),
  CONSTRAINT object_relationship_source_method_check CHECK (
    source_method IN (
      'deterministic',
      'user_created',
      'system_confirmed',
      'human_reviewed',
      'promoted_candidate'
    )
  ),
  CONSTRAINT object_relationship_confidence_check CHECK (confidence IN ('high', 'medium', 'low')),
  CONSTRAINT object_relationship_score_check CHECK (
    confidence_score IS NULL OR confidence_score BETWEEN 0 AND 100
  ),
  CONSTRAINT object_relationship_evidence_array CHECK (jsonb_typeof(evidence_refs) = 'array')
);

CREATE INDEX IF NOT EXISTS object_relationship_source_idx
  ON object_relationship (tenant_id, source_object_ref_id, relationship_type)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS object_relationship_target_idx
  ON object_relationship (tenant_id, target_object_ref_id, relationship_type)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS object_relationship_type_idx
  ON object_relationship (tenant_id, relationship_type)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS context_pack_recipe (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_key TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  allowed_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  include_projection BOOLEAN NOT NULL DEFAULT TRUE,
  include_fields BOOLEAN NOT NULL DEFAULT TRUE,
  include_items BOOLEAN NOT NULL DEFAULT TRUE,
  include_verified_snippets BOOLEAN NOT NULL DEFAULT TRUE,
  include_evidence BOOLEAN NOT NULL DEFAULT TRUE,
  include_relationships BOOLEAN NOT NULL DEFAULT FALSE,
  include_relation_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_memory_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_source_map BOOLEAN NOT NULL DEFAULT FALSE,
  include_full_source_text BOOLEAN NOT NULL DEFAULT FALSE,
  max_related_objects INTEGER NOT NULL DEFAULT 0,
  max_snippets INTEGER,
  max_segments INTEGER,
  source_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_filter JSONB NOT NULL DEFAULT '{}'::jsonb,
  runtime_defaults JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT context_pack_recipe_source_policy_object CHECK (jsonb_typeof(source_policy) = 'object'),
  CONSTRAINT context_pack_recipe_field_filter_object CHECK (jsonb_typeof(field_filter) = 'object'),
  CONSTRAINT context_pack_recipe_runtime_defaults_object CHECK (jsonb_typeof(runtime_defaults) = 'object')
);

ALTER TABLE prepared_object_item
  ADD COLUMN IF NOT EXISTS field_key TEXT,
  ADD COLUMN IF NOT EXISTS value_text TEXT,
  ADD COLUMN IF NOT EXISTS value_number NUMERIC,
  ADD COLUMN IF NOT EXISTS value_boolean BOOLEAN,
  ADD COLUMN IF NOT EXISTS value_date DATE,
  ADD COLUMN IF NOT EXISTS value_datetime TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS value_json JSONB,
  ADD COLUMN IF NOT EXISTS currency TEXT,
  ADD COLUMN IF NOT EXISTS verified_snippet_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];

ALTER TABLE prepared_object_evidence
  ADD COLUMN IF NOT EXISTS verified_snippet_id UUID REFERENCES verified_snippet(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_text_segment_id UUID REFERENCES source_text_segment(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS field_key TEXT;

ALTER TABLE prepared_object_relation_candidate
  ADD COLUMN IF NOT EXISTS target_label TEXT,
  ADD COLUMN IF NOT EXISTS verified_snippet_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN IF NOT EXISTS conflict_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS reasoning_summary TEXT;

ALTER TABLE prepared_object_metadata
  ADD COLUMN IF NOT EXISTS schema_profile_key TEXT,
  ADD COLUMN IF NOT EXISTS prompt_1_result JSONB,
  ADD COLUMN IF NOT EXISTS prompt_2_result JSONB;

ALTER TABLE prepared_object_relation_candidate
  DROP CONSTRAINT IF EXISTS prepared_object_relation_candidate_status_check;
ALTER TABLE prepared_object_relation_candidate
  ADD CONSTRAINT prepared_object_relation_candidate_status_check CHECK (
    candidate_status IN ('pending', 'candidate', 'accepted', 'rejected', 'promoted', 'superseded', 'stale')
  );

ALTER TABLE prepared_object_relation_candidate
  DROP CONSTRAINT IF EXISTS prepared_object_relation_candidate_source_check;
ALTER TABLE prepared_object_relation_candidate
  ADD CONSTRAINT prepared_object_relation_candidate_source_check CHECK (
    candidate_source IN (
      'system_rule',
      'sara_inferred',
      'manual_admin',
      'user_explicit',
      'deterministic',
      'prompt_1',
      'prompt_2',
      'semantic_search',
      'tool_lookup',
      'human'
    )
  );

INSERT INTO object_field_definition (
  field_key,
  label,
  description,
  value_type,
  field_group,
  applies_to_object_types,
  applies_to_schema_profiles,
  aliases,
  is_core,
  is_sensitive
) VALUES
  ('object.title', 'Title', 'Canonical object title.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['title','name']::TEXT[], TRUE, FALSE),
  ('object.semantic_type', 'Semantic type', 'Classified semantic type.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['type','category']::TEXT[], TRUE, FALSE),
  ('object.language', 'Language', 'Detected or source language.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['lang']::TEXT[], TRUE, FALSE),
  ('object.summary_short', 'Short summary', 'Short prepared object summary.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['summary']::TEXT[], TRUE, FALSE),
  ('document.type', 'Document type', 'Document class such as invoice, form, contract, or receipt.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['document type','doc type']::TEXT[], TRUE, FALSE),
  ('document.subtype', 'Document subtype', 'More specific document subtype.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('document.title', 'Document title', 'Document title or heading.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['heading']::TEXT[], FALSE, FALSE),
  ('document.page_count', 'Page count', 'Detected page count.', 'number', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['pages']::TEXT[], TRUE, FALSE),
  ('document.has_signature', 'Has signature', 'Whether a signature appears to be present.', 'boolean', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['signed']::TEXT[], FALSE, FALSE),
  ('document.has_native_text', 'Has native text', 'Whether native extracted text exists.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('document.has_ocr_text', 'Has OCR text', 'Whether OCR extracted text exists.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('document.has_noisy_hidden_text', 'Has noisy hidden text', 'Whether extracted text appears noisy or hidden.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.number', 'Invoice number', 'Invoice or Rechnung number.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['invoice no','rechnung nr','rechnungsnummer']::TEXT[], FALSE, FALSE),
  ('invoice.issue_date', 'Invoice issue date', 'Invoice issue date.', 'date', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['invoice date','rechnungsdatum']::TEXT[], FALSE, FALSE),
  ('invoice.due_date', 'Invoice due date', 'Invoice due date.', 'date', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['due date','fälligkeitsdatum']::TEXT[], FALSE, FALSE),
  ('invoice.amount_due', 'Amount due', 'Invoice amount due.', 'currency', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['total','betrag','amount']::TEXT[], FALSE, FALSE),
  ('invoice.currency', 'Invoice currency', 'Invoice currency.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.vendor_name', 'Vendor name', 'Invoice vendor or issuer name.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['issuer','supplier']::TEXT[], FALSE, FALSE),
  ('invoice.customer_name', 'Customer name', 'Invoice customer name.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.customer_email', 'Customer email', 'Invoice customer email.', 'email', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.tax_reverse_charge', 'Reverse charge', 'Whether invoice references reverse charge tax handling.', 'boolean', 'tax', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['reverse charge']::TEXT[], FALSE, FALSE),
  ('invoice.payment_method', 'Payment method', 'Invoice payment method.', 'string', 'payment', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.amount', 'Refund amount', 'Refund amount.', 'currency', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.currency', 'Refund currency', 'Refund currency.', 'string', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.requested', 'Refund requested', 'Whether a refund is requested.', 'boolean', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.payout_type', 'Payout type', 'Refund payout type.', 'string', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('submission.number', 'Submission number', 'Submission or reference number.', 'string', 'submission', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY['reference','ref']::TEXT[], FALSE, FALSE),
  ('submission.submitted_at', 'Submitted at', 'Submission timestamp.', 'datetime', 'submission', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('submission.region', 'Submission region', 'Submission region.', 'string', 'submission', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('person.full_name', 'Full name', 'Person full name.', 'string', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['name']::TEXT[], TRUE, FALSE),
  ('person.email', 'Person email', 'Person email address.', 'email', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['email']::TEXT[], TRUE, FALSE),
  ('person.address', 'Person address', 'Person postal address.', 'string', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['address']::TEXT[], FALSE, TRUE),
  ('person.social_insurance_number', 'Social insurance number', 'Sensitive social insurance identifier.', 'string', 'person', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, TRUE),
  ('company.name', 'Company name', 'Company legal/display name.', 'string', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['organization']::TEXT[], TRUE, FALSE),
  ('company.domain', 'Company domain', 'Company web/email domain.', 'string', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['domain']::TEXT[], FALSE, FALSE),
  ('company.vat_id', 'VAT ID', 'Company VAT identifier.', 'vat_id', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['uid','ust-id']::TEXT[], FALSE, TRUE),
  ('bank.name', 'Bank name', 'Bank name.', 'string', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('bank.account_holder', 'Account holder', 'Bank account holder.', 'string', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['kontoinhaber']::TEXT[], FALSE, TRUE),
  ('bank.iban', 'IBAN', 'International bank account number.', 'iban', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['iban']::TEXT[], FALSE, TRUE),
  ('bank.bic', 'BIC', 'Bank identifier code.', 'bic', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['bic','swift']::TEXT[], FALSE, TRUE),
  ('signature.present', 'Signature present', 'Whether a signature is present.', 'boolean', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['signed']::TEXT[], FALSE, FALSE),
  ('signature.signer', 'Signer', 'Detected signer.', 'string', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('signature.signed_at', 'Signed at', 'Detected signing date/time.', 'datetime', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('task.status', 'Task status', 'Task status.', 'string', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('task.due_at', 'Task due at', 'Task due date/time.', 'datetime', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['due']::TEXT[], TRUE, FALSE),
  ('email.sender', 'Email sender', 'Email sender.', 'email', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['from']::TEXT[], TRUE, FALSE),
  ('email.recipient', 'Email recipient', 'Email recipient.', 'email', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['to']::TEXT[], TRUE, FALSE),
  ('email.thread_subject', 'Thread subject', 'Email thread subject.', 'string', 'email', ARRAY['email_message','email_thread']::TEXT[], ARRAY[]::TEXT[], ARRAY['subject']::TEXT[], TRUE, FALSE),
  ('calendar.start_at', 'Starts at', 'Calendar event start.', 'datetime', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('calendar.end_at', 'Ends at', 'Calendar event end.', 'datetime', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('asset.filename', 'Filename', 'Current asset filename.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['file name']::TEXT[], TRUE, FALSE),
  ('asset.mime_type', 'MIME type', 'Asset MIME type.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['mime']::TEXT[], TRUE, FALSE),
  ('asset.size_bytes', 'Size bytes', 'Asset size in bytes.', 'number', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['size']::TEXT[], TRUE, FALSE),
  ('asset.text_exists', 'Text exists', 'Whether extracted text exists.', 'boolean', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('asset.text_quality', 'Text quality', 'Latest extracted text quality.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['quality']::TEXT[], TRUE, FALSE)
ON CONFLICT (field_key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  value_type = EXCLUDED.value_type,
  field_group = EXCLUDED.field_group,
  applies_to_object_types = EXCLUDED.applies_to_object_types,
  applies_to_schema_profiles = EXCLUDED.applies_to_schema_profiles,
  aliases = EXCLUDED.aliases,
  is_core = EXCLUDED.is_core,
  is_sensitive = EXCLUDED.is_sensitive,
  updated_at = NOW();

INSERT INTO object_schema_profile (
  profile_key,
  object_type,
  semantic_type,
  required_fields,
  recommended_fields,
  optional_fields,
  relation_rules,
  extraction_rules,
  validation_rules,
  version,
  is_active
) VALUES
  ('document.invoice.v1', 'asset', 'invoice', ARRAY['invoice.number','invoice.amount_due','invoice.currency','invoice.vendor_name']::TEXT[], ARRAY['invoice.issue_date','invoice.due_date','invoice.customer_email','invoice.tax_reverse_charge','invoice.payment_method']::TEXT[], ARRAY['company.vat_id','bank.iban','bank.bic']::TEXT[], '[{"source":"invoice.vendor_name","candidate":"company"},{"source":"invoice.customer_email","candidate":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.refund_request.v1', 'asset', 'refund_request', ARRAY['document.type','refund.amount','refund.currency','submission.number']::TEXT[], ARRAY['bank.iban','bank.bic','signature.present','signature.signer','submission.submitted_at']::TEXT[], ARRAY['person.full_name','company.name']::TEXT[], '[{"source":"signature.signer","candidate":"contact"},{"source":"bank.account_holder","candidate":"contact_or_company"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.contract.v1', 'asset', 'contract', ARRAY['document.type']::TEXT[], ARRAY['document.title','signature.present','signature.signer']::TEXT[], ARRAY['company.name','person.full_name']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.form.v1', 'asset', 'form', ARRAY['document.type']::TEXT[], ARRAY['document.title','submission.number']::TEXT[], ARRAY['person.full_name','company.name']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.receipt.v1', 'asset', 'receipt', ARRAY['document.type']::TEXT[], ARRAY['invoice.amount_due','invoice.currency','invoice.vendor_name']::TEXT[], ARRAY['invoice.issue_date']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('email.message.v1', 'email_message', 'message', ARRAY['email.sender','email.thread_subject']::TEXT[], ARRAY['email.recipient','email.reply_expected','email.deadline']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('email.thread.reply_enablement.v1', 'email_thread', 'reply_enablement', ARRAY['email.thread_subject']::TEXT[], ARRAY['email.reply_expected','email.deadline']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('task.execution.v1', 'task', 'execution', ARRAY['task.status']::TEXT[], ARRAY['task.due_at','task.assignee','task.execution_readiness']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('note.knowledge.v1', 'note', 'knowledge', ARRAY['object.title']::TEXT[], ARRAY['object.summary_short']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('calendar.meeting.v1', 'calendar_event', 'meeting', ARRAY['calendar.start_at','calendar.end_at']::TEXT[], ARRAY['calendar.organizer','calendar.attendee_email','calendar.meeting_purpose']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('contact.identity.v1', 'contact', 'identity', ARRAY['person.full_name']::TEXT[], ARRAY['person.email']::TEXT[], ARRAY['person.address']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('company.identity.v1', 'company', 'identity', ARRAY['company.name']::TEXT[], ARRAY['company.domain','company.vat_id']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('asset.pdf.v1', 'asset', 'pdf', ARRAY['asset.filename','asset.mime_type']::TEXT[], ARRAY['asset.text_exists','asset.text_quality','document.page_count']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE)
ON CONFLICT (profile_key) DO UPDATE SET
  object_type = EXCLUDED.object_type,
  semantic_type = EXCLUDED.semantic_type,
  required_fields = EXCLUDED.required_fields,
  recommended_fields = EXCLUDED.recommended_fields,
  optional_fields = EXCLUDED.optional_fields,
  relation_rules = EXCLUDED.relation_rules,
  extraction_rules = EXCLUDED.extraction_rules,
  validation_rules = EXCLUDED.validation_rules,
  version = EXCLUDED.version,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

INSERT INTO relationship_type_definition (
  relationship_type,
  label,
  inverse_relationship_type,
  allowed_source_types,
  allowed_target_types,
  description,
  auto_confirm_policy,
  is_active
) VALUES
  ('contains', 'Contains', 'contained_in', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source contains target.', 'deterministic_only', TRUE),
  ('contained_in', 'Contained in', 'contains', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is contained in target.', 'deterministic_only', TRUE),
  ('mentions', 'Mentions', 'mentioned_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source mentions target.', 'never', TRUE),
  ('mentioned_by', 'Mentioned by', 'mentions', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is mentioned by target.', 'never', TRUE),
  ('sent_by', 'Sent by', 'sent_to', ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email was sent by contact.', 'high_confidence', TRUE),
  ('sent_to', 'Sent to', 'sent_by', ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email was sent to contact.', 'high_confidence', TRUE),
  ('received_from', 'Received from', NULL, ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email received from contact.', 'high_confidence', TRUE),
  ('attached_to', 'Attached to', 'attachment_of', ARRAY['asset']::TEXT[], ARRAY['email_message']::TEXT[], 'Asset attached to source object.', 'deterministic_only', TRUE),
  ('attachment_of', 'Attachment of', 'has_attachment', ARRAY['asset']::TEXT[], ARRAY['email_message']::TEXT[], 'Asset is attachment of email message.', 'deterministic_only', TRUE),
  ('has_attachment', 'Has attachment', 'attachment_of', ARRAY['email_message']::TEXT[], ARRAY['asset']::TEXT[], 'Email message has asset attachment.', 'deterministic_only', TRUE),
  ('belongs_to', 'Belongs to', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source belongs to target.', 'deterministic_only', TRUE),
  ('related_to', 'Related to', 'related_to', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'General relationship candidate.', 'never', TRUE),
  ('created_by', 'Created by', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source was created by target.', 'deterministic_only', TRUE),
  ('owned_by', 'Owned by', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is owned by target.', 'deterministic_only', TRUE),
  ('assigned_to', 'Assigned to', NULL, ARRAY['task']::TEXT[], ARRAY['contact','user']::TEXT[], 'Task is assigned to contact or user.', 'deterministic_only', TRUE),
  ('signed_by', 'Signed by', NULL, ARRAY['asset']::TEXT[], ARRAY['contact']::TEXT[], 'Document signed by contact.', 'never', TRUE),
  ('submitted_to', 'Submitted to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Document submitted to target.', 'never', TRUE),
  ('issued_by', 'Issued by', NULL, ARRAY['asset']::TEXT[], ARRAY['company']::TEXT[], 'Document issued by company.', 'never', TRUE),
  ('billed_to', 'Billed to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Invoice billed to target.', 'never', TRUE),
  ('paid_by', 'Paid by', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payment by target.', 'never', TRUE),
  ('paid_to', 'Paid to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payment to target.', 'never', TRUE),
  ('payout_to', 'Payout to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payout to target.', 'never', TRUE),
  ('concerns_person', 'Concerns person', NULL, ARRAY[]::TEXT[], ARRAY['contact']::TEXT[], 'Source concerns person/contact.', 'never', TRUE),
  ('concerns_company', 'Concerns company', NULL, ARRAY[]::TEXT[], ARRAY['company']::TEXT[], 'Source concerns company.', 'never', TRUE),
  ('concerns_project', 'Concerns project', NULL, ARRAY[]::TEXT[], ARRAY['project','initiative']::TEXT[], 'Source concerns project.', 'never', TRUE),
  ('handled_by', 'Handled by', NULL, ARRAY[]::TEXT[], ARRAY['contact','user']::TEXT[], 'Source handled by target.', 'never', TRUE),
  ('has_action_item', 'Has action item', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has action item.', 'never', TRUE),
  ('has_decision', 'Has decision', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has decision.', 'never', TRUE),
  ('has_commitment', 'Has commitment', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has commitment.', 'never', TRUE),
  ('has_field', 'Has field', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has canonical field.', 'deterministic_only', TRUE),
  ('supports_fact', 'Supports fact', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source supports fact.', 'deterministic_only', TRUE),
  ('blocks', 'Blocks', 'blocked_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source blocks target.', 'never', TRUE),
  ('blocked_by', 'Blocked by', 'blocks', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is blocked by target.', 'never', TRUE),
  ('supersedes', 'Supersedes', 'superseded_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source supersedes target.', 'deterministic_only', TRUE),
  ('superseded_by', 'Superseded by', 'supersedes', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is superseded by target.', 'deterministic_only', TRUE),
  ('derived_from', 'Derived from', 'source_of', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source derived from target.', 'deterministic_only', TRUE),
  ('source_of', 'Source of', 'derived_from', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is source of target.', 'deterministic_only', TRUE),
  ('linked_to', 'Linked to', 'linked_to', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Explicit linked object relationship.', 'deterministic_only', TRUE),
  ('has_attendee', 'Has attendee', NULL, ARRAY['calendar_event']::TEXT[], ARRAY['contact']::TEXT[], 'Calendar event has exact contact attendee.', 'deterministic_only', TRUE)
ON CONFLICT (relationship_type) DO UPDATE SET
  label = EXCLUDED.label,
  inverse_relationship_type = EXCLUDED.inverse_relationship_type,
  allowed_source_types = EXCLUDED.allowed_source_types,
  allowed_target_types = EXCLUDED.allowed_target_types,
  description = EXCLUDED.description,
  auto_confirm_policy = EXCLUDED.auto_confirm_policy,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

INSERT INTO context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  ('object_overview_pack', 'General object overview for agents and UI.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, 0, 10, 10, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('answerability_pack', 'Answerability gates and missing context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, TRUE, FALSE, 0, 10, 20, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('document_exact_answer_pack', 'Document exact-answer context without default full source.', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1','document.invoice.v1','document.refund_request.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 5, 20, 40, '{"raw_source_default":false,"requires_detail_tool_for_full_text":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('document_fact_extraction_pack', 'Document fact extraction context.', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 5, 30, 60, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('reply_enablement_pack', 'Email reply enablement context.', ARRAY['email_message','email_thread']::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('task_execution_pack', 'Task execution planning context.', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('crm_identity_pack', 'CRM identity context.', ARRAY['contact','company']::TEXT[], ARRAY['contact.identity.v1','company.identity.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 20, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('prompt_1_gate_pack', 'Prompt 1 metadata-only gate input.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, FALSE, FALSE, TRUE, FALSE, TRUE, FALSE, 0, 10, 10, '{"raw_source_default":false,"prompt_1_no_tools":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('prompt_2_enrichment_pack', 'Prompt 2 read-only enrichment planning context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 20, 30, 80, '{"raw_source_default":false,"source_tools_allowed":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('ui_inspector_pack', 'Object AI Workbench inspector payload.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 20, 30, 80, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('search_result_pack', 'Compact search result context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, FALSE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, 0, 5, 0, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE)
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();
`

export const down = `
DROP TABLE IF EXISTS context_pack_recipe;
DROP TABLE IF EXISTS object_relationship;
DROP TABLE IF EXISTS relationship_type_definition;
DROP TABLE IF EXISTS prepared_object_field;
DROP TABLE IF EXISTS object_schema_profile;
DROP TABLE IF EXISTS object_field_definition;
DROP TABLE IF EXISTS verified_snippet;
DROP TABLE IF EXISTS source_text_segment;
DROP TABLE IF EXISTS object_source;

ALTER TABLE prepared_object_metadata
  DROP COLUMN IF EXISTS prompt_2_result,
  DROP COLUMN IF EXISTS prompt_1_result,
  DROP COLUMN IF EXISTS schema_profile_key;

ALTER TABLE prepared_object_relation_candidate
  DROP COLUMN IF EXISTS reasoning_summary,
  DROP COLUMN IF EXISTS conflict_flags,
  DROP COLUMN IF EXISTS verified_snippet_ids,
  DROP COLUMN IF EXISTS target_label;

ALTER TABLE prepared_object_evidence
  DROP COLUMN IF EXISTS field_key,
  DROP COLUMN IF EXISTS source_text_segment_id,
  DROP COLUMN IF EXISTS verified_snippet_id;

ALTER TABLE prepared_object_item
  DROP COLUMN IF EXISTS verified_snippet_ids,
  DROP COLUMN IF EXISTS currency,
  DROP COLUMN IF EXISTS value_json,
  DROP COLUMN IF EXISTS value_datetime,
  DROP COLUMN IF EXISTS value_date,
  DROP COLUMN IF EXISTS value_boolean,
  DROP COLUMN IF EXISTS value_number,
  DROP COLUMN IF EXISTS value_text,
  DROP COLUMN IF EXISTS field_key;
`
