'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  CodeBlock,
  Dialog,
  DialogContent,
  DialogFooter,
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Field,
  Input,
  PanelCard,
  SaraIcon,
  SearchField,
  StateNotice,
  StatTile,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  cn,
} from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { JsonBlock, LoadingRows, OperationsPage, SelectField, ops } from '../_parts/OperationsParts'
import {
  CheckRow,
  Disclosure,
  LabelWithHelp,
  ToneBadge,
  op,
  toneOf,
  type OperatorTone,
} from './operator-parts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface PreparedObjectSummary {
  total_refs: number
  completed_refs: number
  partial_refs: number
  pending_refs: number
  failed_refs: number
  blocked_refs: number
  stale_refs: number
  pending_jobs: number
  failed_jobs: number
  skipped_jobs: number
  stale_metadata: number
  cost_units: number
}

interface PreparedObjectJob {
  id: string
  status: string
  skip_reason: string | null
  job_kind: string
  attempt: number
  max_attempts: number
  updated_at: string
  object_type: string
  object_id: string
  ai_enrichment_state: string
  recipe_key: string | null
  prompt_layer?: string | null
}

interface PreparedObjectJobGroup {
  status: string
  skip_reason: string | null
  recipe_key: string | null
  prompt_layer: string | null
  object_type: string
  count: number
  latest_updated_at: string | null
  expected: boolean
}

interface PreparedObjectTypeCoverage {
  object_type: string
  registered_count: number
  current_metadata_count: number
  pending_jobs: number
  skipped_jobs: number
  failed_jobs: number
  stale_count: number
  last_registered_at: string | null
  last_job_at: string | null
}

interface ObjectLayerHealthCountByType {
  object_type: string
  count: number
}

interface ObjectLayerHealthSummary {
  missing_metadata_by_type: ObjectLayerHealthCountByType[]
  stale_projection_by_type: ObjectLayerHealthCountByType[]
  failed_jobs_by_type: ObjectLayerHealthCountByType[]
  relation_candidates_by_type: ObjectLayerHealthCountByType[]
  relation_candidate_count: number
  source_quality_warning_count: number
  answerability_warning_count: number
  identity_warning_count: number
  extraction_failure_count: number
}

interface WorkbenchObject {
  object_ref_id: string
  object_type: string
  object_id: string
  source_kind: string
  title: string | null
  safe_to_answer_from_metadata: boolean
  detail_required: boolean
  raw_source_required: boolean
  metadata_status: string
  ai_enrichment_state: string
  confidence_score: number
  missing_tool: boolean
  missing_tool_mappings: unknown[]
  last_job_at: string | null
  updated_at: string
}

interface PromptRevision {
  id: string
  runtime_key: string
  prompt_key: string
  version: number
  status: 'draft' | 'active' | 'archived'
  system_prompt_template: string
  user_prompt_template: string
  output_schema_version: string
  model_profile: Record<string, unknown>
  tool_scope_key: string
  prompt_hash: string
  notes: string | null
  activated_at?: string | null
  updated_at: string
}

interface RuntimeRevisionSummary {
  id: string
  runtime_key: string
  prompt_key: string
  version: number
  status: string
  prompt_hash: string
  activated_at: string | null
  updated_at: string | null
}

interface RuntimeSummary {
  deterministic_metadata_enabled: boolean
  object_enrichment_lane_enabled: boolean
  prompt_1_live_enabled: boolean
  prompt_1_queue_flag_enabled: boolean
  prompt_2_live_enabled: boolean
  prompt_2_queue_flag_enabled: boolean
  active_prompt_1_revision: RuntimeRevisionSummary | null
  active_prompt_2_revision: RuntimeRevisionSummary | null
  expected_skipped_jobs_by_reason: Array<{
    reason: string
    count: number
    explanation: string
  }>
  unexpected_issue_counts: {
    failed_jobs: number
    stale_metadata: number
    missing_tool_mappings: number
    unexpected_skipped_jobs: number
  }
  explanations?: Record<string, string>
}

interface PromptFixture {
  id: string
  runtime_key: string
  recipe_key: string
  object_type: string
  name: string
  input_snapshot?: Record<string, unknown>
  expected_assertions?: Record<string, unknown>
}

interface PromptEvalRun {
  id: string
  runtime_key: string
  prompt_revision_id: string
  fixture_id: string
  result_json?: Record<string, unknown>
  assertion_results?: Array<Record<string, unknown>>
  passed: boolean
  dry_run: boolean
  token_usage_input: number
  token_usage_output: number
  cost_microcents: number
  fixture_only?: boolean
  live_enrichment?: boolean
  eval_mode?: 'dry_fixture' | 'real_fixture_llm'
  model_profile?: Record<string, unknown>
  raw_model_output?: Record<string, unknown>
  parsed_output?: Record<string, unknown>
  created_at: string
  fixture_name?: string
  prompt_key?: string
  version?: number
  prompt_status?: string
  object_type?: string
}

interface ToolMappingRow {
  object_type: string
  requested_tool: string
  available: boolean
  dynamic?: boolean
  missing_projection_count: number
}

interface ToolMappingSummary {
  mappings: ToolMappingRow[]
  missing_tool_count: number
  generated_at: string
}

type PromptBackfillScopeKey =
  | 'email_message'
  | 'email_thread'
  | 'calendar_event'
  | 'asset'
  | 'note'
  | 'task'

type PromptBackfillObjectFamilyKey =
  | 'task'
  | 'note'
  | 'contact'
  | 'company'
  | 'initiative'
  | 'initiative_goal'
  | 'initiative_deliverable'
  | 'ai_proposal'
  | 'agent_todo'
  | 'calendar_event'
  | 'email_message'
  | 'email_thread'
  | 'asset'

type CalendarRecurrenceMetadataPolicy = 'per_occurrence_with_series_cache' | 'per_occurrence_only'

type CalendarNewDatasetTrigger =
  | 'title_changed'
  | 'description_changed'
  | 'attendees_changed'
  | 'time_changed'
  | 'location_changed'
  | 'status_changed'
  | 'attachments_changed'
  | 'notes_changed'
  | 'source_hash_changed'

interface PromptBackfillScopeSetting {
  enabled: boolean
  lookback_months: number
}

interface TenantPromptBackfillScopeSetting {
  enabled: boolean
  max_lookback_months: number
}

interface ObjectPromptBackfillPolicySettings {
  enabled: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  prompt_1_canary_enabled: boolean
  prompt_2_canary_enabled: boolean
  historical_runs_enabled: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  include_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillScopeKey, PromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    create_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

interface TenantObjectPromptBackfillPolicySettings {
  enabled: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  allow_prompt_1_canary: boolean
  allow_prompt_2_canary: boolean
  allow_historical_runs: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  allow_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillObjectFamilyKey, TenantPromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    required_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

interface EffectivePromptBackfillScopeSetting {
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  user_configurable: boolean
  lookback_months: number
  tenant_max_lookback_months: number
  capped_by_tenant: boolean
}

interface EffectiveObjectPromptBackfillPolicySettings {
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  prompt_1_canary_enabled: boolean
  prompt_2_canary_enabled: boolean
  historical_runs_enabled: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  include_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillObjectFamilyKey, EffectivePromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    create_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

interface ObjectPromptBackfillEstimateRow {
  object_type: PromptBackfillObjectFamilyKey
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  user_configurable: boolean
  lookback_months: number
  tenant_max_lookback_months: number
  capped_by_tenant: boolean
  cutoff_at: string
  estimated_candidates: number
}

interface ObjectPromptBackfillEstimate {
  generated_at: string
  policy_enabled: boolean
  enabled_scope_count: number
  estimated_total_candidates: number
  by_object_type: ObjectPromptBackfillEstimateRow[]
  notes: string[]
}

interface ObjectPromptBackfillPolicyResponse {
  settings: ObjectPromptBackfillPolicySettings
  user_policy?: ObjectPromptBackfillPolicySettings
  tenant_policy?: TenantObjectPromptBackfillPolicySettings
  effective_policy?: EffectiveObjectPromptBackfillPolicySettings
  defaults: ObjectPromptBackfillPolicySettings
  tenant_defaults?: TenantObjectPromptBackfillPolicySettings
  choices: {
    scope_keys: PromptBackfillScopeKey[]
    object_family_keys: PromptBackfillObjectFamilyKey[]
    calendar_recurrence_metadata_policies: CalendarRecurrenceMetadataPolicy[]
    calendar_new_dataset_triggers: CalendarNewDatasetTrigger[]
    limits: {
      min_lookback_months: number
      max_lookback_months: number
      min_jobs_per_day: number
      max_jobs_per_day: number
      min_cost_units_per_day: number
      max_cost_units_per_day: number
    }
  }
  estimate: ObjectPromptBackfillEstimate
}

interface PromptBackfillDryRunCandidate {
  object_ref_id: string
  object_type: PromptBackfillObjectFamilyKey
  object_id: string
  source_age_at: string
  already_processed: boolean
  reason_codes?: string[]
  recommended_prompt_phase: string
  context_pack_recipe: string
  eligibility_reason: string
  blocked_reason: string | null
  calendar_prompt_dataset_key?: string
  calendar_series_key?: string
  calendar_fingerprint?: string
  calendar_reuse_policy?: CalendarRecurrenceMetadataPolicy
}

interface PromptBackfillDryRunGroup {
  object_type: PromptBackfillObjectFamilyKey
  enabled: boolean
  reason_codes?: string[]
  lookback_months: number
  cutoff_at: string
  estimated_candidates: number
  new_candidate_count: number
  already_processed_count: number
  selected_count: number
  blocked_count: number
  blocked_reason: string | null
  latest_run_status?: string | null
  latest_run_at?: string | null
  candidates: PromptBackfillDryRunCandidate[]
}

interface PromptBackfillDryRunPlan {
  schema_version: string
  generated_at: string
  prompt_execution_enabled: false
  dry_run_only: true
  totals: {
    estimated_candidates: number
    selected_count: number
    blocked_count: number
    sampled_candidate_count: number
  }
  groups: PromptBackfillDryRunGroup[]
  notes: string[]
  plan_hash: string
}

interface PromptBackfillDryRunResponse {
  status: string
  dry_run: PromptBackfillDryRunPlan
}

interface ObjectPromptRun {
  id: string
  runtime_key: string
  prompt_revision_id: string | null
  run_kind: string
  status: string
  dry_run_plan_hash: string | null
  object_type: string | null
  requested_lookback_months: number | null
  sample_limit: number
  selected_count: number
  already_processed_count: number
  blocked_count: number
  completed_count: number
  failed_count: number
  review_candidate_count: number
  cost_microcents: number
  result_summary?: Record<string, unknown>
  started_at: string | null
  completed_at: string | null
  created_at: string
}

interface ObjectPromptLedgerEntry {
  id: string
  run_id: string | null
  object_ref_id: string
  runtime_key: string
  recipe_key: string
  status: string
  skip_reason: string | null
  object_type: string
  object_id: string
  created_at: string
  updated_at: string
}

interface ObjectPromptRunsResponse {
  status: string
  runs: ObjectPromptRun[]
  ledger_entries: ObjectPromptLedgerEntry[]
  generated_at: string
}

interface PromptCanaryStartResponse {
  status: string
  result: {
    run_id: string
    status: string
    selected_count: number
    completed_count: number
    failed_count: number
    already_processed_count: number
    review_candidate_count: number
    dry_run_plan_hash: string
  }
}

interface PromptEvalBatchResponse {
  status: string
  eval_runs: PromptEvalRun[]
  fixture_count: number
  failed_count: number
  errors: Array<{ fixture_id: string; message: string }>
  generated_at: string
}

interface SummaryResponse {
  summary: PreparedObjectSummary
  by_object_type?: PreparedObjectTypeCoverage[]
  object_layer_health?: ObjectLayerHealthSummary
  runtime_summary?: RuntimeSummary
  job_groups?: PreparedObjectJobGroup[]
  generated_at: string
}

interface JobsResponse {
  jobs: PreparedObjectJob[]
  groups?: PreparedObjectJobGroup[]
  generated_at: string
}

interface WorkbenchObjectsResponse {
  objects: WorkbenchObject[]
  generated_at: string
  paging: {
    limit: number
    offset: number
    has_more: boolean
  }
}

interface PromptRevisionsResponse {
  revisions: PromptRevision[]
}

interface PromptFixturesResponse {
  fixtures: PromptFixture[]
}

interface PromptEvalsResponse {
  eval_runs: PromptEvalRun[]
}

const LIGHT_GATE_RUNTIME = 'prepared_metadata.light_gate'
const AGENTIC_RUNTIME = 'prepared_metadata.agentic_enrichment'

const EMPTY_SUMMARY: PreparedObjectSummary = {
  total_refs: 0,
  completed_refs: 0,
  partial_refs: 0,
  pending_refs: 0,
  failed_refs: 0,
  blocked_refs: 0,
  stale_refs: 0,
  pending_jobs: 0,
  failed_jobs: 0,
  skipped_jobs: 0,
  stale_metadata: 0,
  cost_units: 0,
}

const EMPTY_RUNTIME_SUMMARY: RuntimeSummary = {
  deterministic_metadata_enabled: false,
  object_enrichment_lane_enabled: false,
  prompt_1_live_enabled: false,
  prompt_1_queue_flag_enabled: false,
  prompt_2_live_enabled: false,
  prompt_2_queue_flag_enabled: false,
  active_prompt_1_revision: null,
  active_prompt_2_revision: null,
  expected_skipped_jobs_by_reason: [],
  unexpected_issue_counts: {
    failed_jobs: 0,
    stale_metadata: 0,
    missing_tool_mappings: 0,
    unexpected_skipped_jobs: 0,
  },
  explanations: {},
}

const EMPTY_OBJECT_LAYER_HEALTH: ObjectLayerHealthSummary = {
  missing_metadata_by_type: [],
  stale_projection_by_type: [],
  failed_jobs_by_type: [],
  relation_candidates_by_type: [],
  relation_candidate_count: 0,
  source_quality_warning_count: 0,
  answerability_warning_count: 0,
  identity_warning_count: 0,
  extraction_failure_count: 0,
}

const PROMPT_BACKFILL_SCOPE_KEYS: PromptBackfillScopeKey[] = [
  'email_message',
  'email_thread',
  'calendar_event',
  'asset',
  'note',
  'task',
]

const PROMPT_BACKFILL_OBJECT_FAMILY_KEYS: PromptBackfillObjectFamilyKey[] = [
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
  'email_message',
  'email_thread',
  'asset',
]

const CALENDAR_NEW_DATASET_TRIGGERS: CalendarNewDatasetTrigger[] = [
  'title_changed',
  'description_changed',
  'attendees_changed',
  'time_changed',
  'location_changed',
  'status_changed',
  'attachments_changed',
  'notes_changed',
  'source_hash_changed',
]

const EMPTY_PROMPT_BACKFILL_POLICY: ObjectPromptBackfillPolicySettings = {
  enabled: false,
  dry_run_required: true,
  require_review_before_live: true,
  prompt_1_canary_enabled: false,
  prompt_2_canary_enabled: false,
  historical_runs_enabled: false,
  max_jobs_per_day: 250,
  max_cost_units_per_day: 1000,
  include_raw_source_by_default: false,
  skip_when_metadata_safe: true,
  object_scopes: {
    email_message: { enabled: true, lookback_months: 6 },
    email_thread: { enabled: true, lookback_months: 6 },
    calendar_event: { enabled: true, lookback_months: 12 },
    asset: { enabled: true, lookback_months: 12 },
    note: { enabled: false, lookback_months: 24 },
    task: { enabled: false, lookback_months: 24 },
  },
  calendar: {
    recurrence_metadata_policy: 'per_occurrence_with_series_cache',
    reuse_when_fingerprint_unchanged: true,
    tie_notes_to_event_instance: true,
    create_new_dataset_on: [...CALENDAR_NEW_DATASET_TRIGGERS],
  },
}

const EMPTY_TENANT_PROMPT_BACKFILL_POLICY: TenantObjectPromptBackfillPolicySettings = {
  enabled: false,
  dry_run_required: true,
  require_review_before_live: true,
  allow_prompt_1_canary: false,
  allow_prompt_2_canary: false,
  allow_historical_runs: false,
  max_jobs_per_day: 250,
  max_cost_units_per_day: 1000,
  allow_raw_source_by_default: false,
  skip_when_metadata_safe: true,
  object_scopes: {
    task: { enabled: false, max_lookback_months: 24 },
    note: { enabled: false, max_lookback_months: 24 },
    contact: { enabled: false, max_lookback_months: 24 },
    company: { enabled: false, max_lookback_months: 24 },
    initiative: { enabled: false, max_lookback_months: 24 },
    initiative_goal: { enabled: false, max_lookback_months: 24 },
    initiative_deliverable: { enabled: false, max_lookback_months: 24 },
    ai_proposal: { enabled: false, max_lookback_months: 24 },
    agent_todo: { enabled: false, max_lookback_months: 24 },
    calendar_event: { enabled: true, max_lookback_months: 12 },
    email_message: { enabled: true, max_lookback_months: 6 },
    email_thread: { enabled: true, max_lookback_months: 6 },
    asset: { enabled: true, max_lookback_months: 12 },
  },
  calendar: {
    recurrence_metadata_policy: 'per_occurrence_with_series_cache',
    reuse_when_fingerprint_unchanged: true,
    tie_notes_to_event_instance: true,
    required_new_dataset_on: [...CALENDAR_NEW_DATASET_TRIGGERS],
  },
}

const EMPTY_EFFECTIVE_PROMPT_BACKFILL_POLICY: EffectiveObjectPromptBackfillPolicySettings = {
  enabled: false,
  tenant_enabled: false,
  user_enabled: false,
  dry_run_required: true,
  require_review_before_live: true,
  prompt_1_canary_enabled: false,
  prompt_2_canary_enabled: false,
  historical_runs_enabled: false,
  max_jobs_per_day: 250,
  max_cost_units_per_day: 1000,
  include_raw_source_by_default: false,
  skip_when_metadata_safe: true,
  object_scopes: Object.fromEntries(
    PROMPT_BACKFILL_OBJECT_FAMILY_KEYS.map((key) => [
      key,
      {
        enabled: false,
        tenant_enabled: false,
        user_enabled: PROMPT_BACKFILL_SCOPE_KEYS.includes(key as PromptBackfillScopeKey),
        user_configurable: PROMPT_BACKFILL_SCOPE_KEYS.includes(key as PromptBackfillScopeKey),
        lookback_months: 1,
        tenant_max_lookback_months: 1,
        capped_by_tenant: false,
      },
    ])
  ) as Record<PromptBackfillObjectFamilyKey, EffectivePromptBackfillScopeSetting>,
  calendar: {
    recurrence_metadata_policy: 'per_occurrence_with_series_cache',
    reuse_when_fingerprint_unchanged: true,
    tie_notes_to_event_instance: true,
    create_new_dataset_on: [...CALENDAR_NEW_DATASET_TRIGGERS],
  },
}

const EMPTY_PROMPT_BACKFILL_ESTIMATE: ObjectPromptBackfillEstimate = {
  generated_at: '',
  policy_enabled: false,
  enabled_scope_count: 0,
  estimated_total_candidates: 0,
  by_object_type: [],
  notes: [],
}

const PROMPT_BACKFILL_SCOPE_COPY: Record<
  PromptBackfillScopeKey,
  { label: string; detail: string }
> = {
  email_message: {
    label: 'Email messages',
    detail: 'Individual imported emails. Highest volume; use shorter windows first.',
  },
  email_thread: {
    label: 'Email threads',
    detail: 'Conversation-level email context. Useful for reply readiness and history.',
  },
  calendar_event: {
    label: 'Calendar events',
    detail: 'Meeting occurrences. Notes and outcomes stay tied to the exact event.',
  },
  asset: {
    label: 'Documents and assets',
    detail: 'PDFs and files. Full source text still stays in the source layer.',
  },
  note: {
    label: 'Notes',
    detail: 'User-created notes. Usually safer to enable after imported-source prompts are stable.',
  },
  task: {
    label: 'Tasks',
    detail: 'Operational tasks. Usually high-value but already has deterministic structure.',
  },
}

const PROMPT_BACKFILL_OBJECT_FAMILY_COPY: Record<PromptBackfillObjectFamilyKey, string> = {
  task: 'Tasks',
  note: 'Notes',
  contact: 'Contacts',
  company: 'Companies',
  initiative: 'Initiatives',
  initiative_goal: 'Initiative goals',
  initiative_deliverable: 'Initiative deliverables',
  ai_proposal: 'AI proposals',
  agent_todo: 'Agent todos',
  calendar_event: 'Calendar events',
  email_message: 'Email messages',
  email_thread: 'Email threads',
  asset: 'Documents/assets',
}

const CALENDAR_TRIGGER_COPY: Record<CalendarNewDatasetTrigger, string> = {
  title_changed: 'Title',
  description_changed: 'Description or agenda',
  attendees_changed: 'Attendees',
  time_changed: 'Time',
  location_changed: 'Location',
  status_changed: 'Status',
  attachments_changed: 'Attachments',
  notes_changed: 'Notes/outcomes',
  source_hash_changed: 'Provider source hash',
}

const METADATA_STATUS_OPTIONS = [
  '',
  'missing_metadata',
  'missing_projection',
  'stale',
  'incomplete',
  'partial',
  'deterministic_ready',
  'complete',
]

type WorkbenchTab = 'state' | 'policy' | 'objects' | 'issues' | 'prompt_lab' | 'inspector' | 'debug'

const HELP_TEXT = {
  safeFromMetadata:
    'Yes means SARA may answer from the prepared digest and structured facts. No means the digest is only a routing summary and SARA should inspect detail or raw source data before answering.',
  detailRequired:
    'A source-specific read is needed before a final answer. For an asset, that usually means opening the extracted document text or another detail reader.',
  rawSourceRequired:
    'The prepared metadata is not enough evidence. SARA must inspect the original provider record, source record, or extracted document text before answering.',
  objectIdentity:
    'This describes the registered source record. The first part is the object kind; the second part explains how SARA got it. Raw keys stay in debug details.',
  primaryVerdict: 'The action SARA should take for this object right now.',
  saraUsableNow:
    'This is the short admin summary of what SARA can use without guessing. It shows the digest, the current verdict, blockers, recommended tools, and source policy.',
  metadataStatus:
    'Whether prepared metadata exists and is current for this object. This is different from whether the metadata is enough to answer a user.',
  assetDocumentText:
    'Raw extracted text for an asset, such as a PDF or attachment. It is source evidence below the metadata layer; it is not the same as metadata-safe content.',
  assetTextExists: 'Whether SARA has extracted document text stored for this asset version.',
  assetReadableForAi:
    'Whether the extracted asset text is marked usable by AI readers. Even when readable, it is raw source evidence and should be used only when the verdict requires source/detail data.',
  objectLayerRawText:
    'Shows whether the prepared object layer has canonical extracted source text for this object. For assets, this comes from the current asset version text record and recent extraction attempts.',
  skipped:
    'A job was intentionally not executed. Prompt 2 skips are expected while Prompt 2 live enrichment is disabled.',
  activePrompt:
    'The selected prompt revision for a prompt runtime. This is configuration selection, not proof that live execution is enabled.',
  liveRuntime:
    'Whether background object enrichment currently executes that prompt against real objects.',
  prompt1:
    'Prompt 1 is the metadata-only gate for low-confidence or uncertain objects. It is not a live runtime here.',
  prompt2:
    'Prompt 2 is full enrichment with read-only evidence tools. It is currently disabled for live object enrichment.',
  testCase:
    'A stored fixture used to evaluate a prompt revision without changing prepared metadata or live jobs.',
  evalResult: 'The stored outcome of running one prompt revision against one test case.',
  toolMapping:
    'The detail tool SARA should call when prepared metadata says an object needs a source-specific read.',
  missingTool:
    'Prepared metadata asks for a detail tool that is not currently available for that object type.',
  promptDebug:
    'Prompt hash, schema, and tool scope are debug identifiers for versioning, output validation, and allowed tools.',
  inspectorDebugDetails:
    'These panels are for troubleshooting. They explain why the prepared metadata says safe, detail required, or raw source required; they are not the same as the raw source text below.',
  objectRefMetadata:
    'The registered object identity plus prepared metadata and answerability flags. This is the metadata summary SARA can inspect before opening raw source data.',
  projectionToolMapping:
    'The compact agent-facing projection and the next detail tools SARA should call. If this says raw source required, the extracted text panel below is source evidence, not metadata-safe content.',
  questionsEvidenceCandidates:
    'Recipe questions, extracted structured items, evidence references, and candidate relations or memories produced by metadata preparation.',
  rawContextBundle:
    'The exact prepared-object tool payload returned to SARA. It includes metadata, gates, and recommendations; it does not mean raw asset text is safe to answer from metadata alone.',
}

const OBJECT_TYPE_LABELS: Record<string, string> = {
  asset: 'Asset',
  calendar_event: 'Calendar event',
  company: 'Company',
  contact: 'Contact',
  email_message: 'Email message',
  email_thread: 'Email thread',
  note: 'Note',
  task: 'Task',
}

const SOURCE_KIND_LABELS: Record<string, string> = {
  provider_synced: 'Imported from provider',
  user_created: 'Created in SARA',
  manual: 'Created in SARA',
  system_generated: 'Created by SARA',
  synthetic: 'Synthetic test data',
}

const TEST_CASE_PURPOSES: Record<string, string> = {
  email_keep_low_uncertain: 'Uncertain low-priority email',
  email_keep_normal_conflicting_lane_signals: 'Conflicting imported email signals',
  email_drop_or_quarantine: 'Policy-filtered email',
  email_keep_high_reply_possible: 'High-priority reply-like email',
  imported_contact_low_confidence: 'Low-confidence imported contact',
  imported_company_low_confidence: 'Low-confidence imported company',
  unclear_asset_imported: 'Unclear imported asset',
  calendar_subscription_uncertain: 'Uncertain subscription calendar event',
  user_created_task: 'User-created task',
  user_created_note: 'User-created note',
  manual_contact: 'Manual contact',
  manual_company: 'Manual company',
  real_calendar_meeting: 'Real calendar meeting',
  eval_fixture_v1: 'Synthetic Prompt 2 enrichment case',
}

function preparedSkipReason(reason: string | null, status: string): string {
  const stored = reason?.trim()
  if (!stored)
    return status === 'skipped' ? 'Grund beim Import nicht übernommen' : 'Kein Grund gespeichert'
  const labels: Record<string, string> = {
    'PREPARED_OBJECTS_AGENTIC_ENABLED=false': 'Vollständige KI-Aufbereitung ist ausgeschaltet.',
    'PREPARED_OBJECTS_LIGHT_LLM_ENABLED=false': 'Kurze KI-Aufbereitung ist ausgeschaltet.',
    agentic_not_implemented_v1: 'Vollständige KI-Aufbereitung ist noch nicht verfügbar.',
    light_llm_not_implemented_v1: 'Kurze KI-Aufbereitung ist noch nicht verfügbar.',
    stale_reprocess_required:
      'Die Quelle hat sich geändert; eine neue Aufbereitung ist erforderlich.',
  }
  return Object.prototype.hasOwnProperty.call(labels, stored) ? labels[stored]! : stored
}

function formatNumber(value: number | null | undefined): string {
  return new Intl.NumberFormat().format(value ?? 0)
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '-'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '-' : formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown, fallback = '-'): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function runtimeName(runtimeKey: string): string {
  if (runtimeKey === LIGHT_GATE_RUNTIME) return 'Prompt 1'
  if (runtimeKey === AGENTIC_RUNTIME) return 'Prompt 2'
  return runtimeKey
}

function recipePurpose(recipeKey: string, fallbackName?: string): string {
  const shortKey = recipeKey.split('.').pop() ?? recipeKey
  return TEST_CASE_PURPOSES[shortKey] ?? fallbackName ?? shortKey.split('_').join(' ')
}

function compactId(value: string | null | undefined): string {
  return value ? value.slice(0, 8) : '-'
}

function formatKeyLabel(value: string | null | undefined): string {
  if (!value) return '-'
  return value
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function objectTypeLabel(value: string | null | undefined): string {
  return value ? (OBJECT_TYPE_LABELS[value] ?? formatKeyLabel(value)) : '-'
}

function sourceKindLabel(value: string | null | undefined): string {
  return value ? (SOURCE_KIND_LABELS[value] ?? formatKeyLabel(value)) : '-'
}

function objectIdentityLabel(
  objectType: string | null | undefined,
  sourceKind: string | null | undefined
): string {
  const typeLabel = objectTypeLabel(objectType)
  const sourceLabel = sourceKindLabel(sourceKind)
  if (sourceKind === 'provider_synced') return `${typeLabel} imported from provider`
  if (sourceKind === 'manual' || sourceKind === 'user_created')
    return `${typeLabel} created in SARA`
  if (sourceKind === 'system_generated') return `${typeLabel} created by SARA`
  return `${typeLabel} · ${sourceLabel}`
}

function objectIdentityHelp(
  objectType: string | null | undefined,
  sourceKind: string | null | undefined
): string {
  const typeLabel = objectTypeLabel(objectType)
  const sourceLabel = sourceKindLabel(sourceKind)
  if (sourceKind === 'provider_synced') {
    return `${typeLabel} is the kind of record. Imported from provider means it came from a connected source, not from a manual SARA entry. Raw keys: ${objectType ?? '-'} / ${sourceKind}.`
  }
  if (sourceKind === 'manual' || sourceKind === 'user_created') {
    return `${typeLabel} is the kind of record. Created in SARA means this record was made inside SARA instead of imported from a provider. Raw keys: ${objectType ?? '-'} / ${sourceKind}.`
  }
  return `${typeLabel} is the kind of record. ${sourceLabel} explains where SARA got it. Raw keys: ${objectType ?? '-'} / ${sourceKind ?? '-'}.`
}

function metadataSafetyCopy(safe: boolean): {
  label: string
  tone: 'good' | 'warn'
  detail: string
} {
  if (safe) {
    return {
      label: 'Metadata summary is enough',
      tone: 'good',
      detail:
        'SARA can answer from the prepared digest and structured facts without opening the original record.',
    }
  }
  return {
    label: 'Metadata summary is not enough',
    tone: 'warn',
    detail:
      'The prepared digest can help route the object, but SARA should not answer from it alone.',
  }
}

function detailRequirementCopy(required: boolean): {
  label: string
  tone: 'good' | 'warn'
  detail: string
} {
  if (required) {
    return {
      label: 'Open detail before answering',
      tone: 'warn',
      detail: 'SARA should call the recommended detail reader before giving a final answer.',
    }
  }
  return {
    label: 'No detail read needed',
    tone: 'good',
    detail:
      'Prepared metadata is enough for this decision path; no extra detail reader is required.',
  }
}

function rawSourceRequirementCopy(required: boolean): {
  label: string
  tone: 'good' | 'bad'
  detail: string
} {
  if (required) {
    return {
      label: 'Read raw source before answering',
      tone: 'bad',
      detail:
        'SARA needs the original provider record or extracted source text before it can answer safely.',
    }
  }
  return {
    label: 'Raw source not needed',
    tone: 'good',
    detail: 'SARA does not need to inspect the original source for this answerability decision.',
  }
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => stringList(entry))
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

function assetExtractionReason(latestAttempt: Record<string, unknown>): string {
  const status = stringValue(latestAttempt.status, '')
  const qualityState = stringValue(latestAttempt.quality_state, '')
  const source = stringValue(latestAttempt.source, '')
  const warnings = stringList(latestAttempt.warnings_json)
  const errors = stringList(latestAttempt.errors_json)
  const parts: string[] = []

  if (status) parts.push(`latest extraction ${formatKeyLabel(status).toLowerCase()}`)
  if (qualityState && qualityState !== status) {
    parts.push(`quality ${formatKeyLabel(qualityState).toLowerCase()}`)
  }
  if (source) parts.push(`source ${formatKeyLabel(source)}`)
  if (errors.length) parts.push(`error ${errors[0]}`)
  if (warnings.length) parts.push(`warning ${warnings[0]}`)

  return parts.join(' · ')
}

function objectLayerRawTextStatus({
  objectType,
  assetDocumentText,
  extractionAttempts,
  extractedText,
  rawSourceRequired,
}: {
  objectType: string
  assetDocumentText: Record<string, unknown>
  extractionAttempts: unknown[]
  extractedText: string
  rawSourceRequired: boolean
}): {
  label: string
  tone: 'good' | 'warn' | 'bad' | 'info' | 'default'
  detail: string
  summary: string
  charCount: number
  sourceLabel: string
  latestReason: string
} {
  if (objectType !== 'asset') {
    return {
      label: 'Raw text not tracked here',
      tone: 'info',
      detail:
        'This inspector exposes object-layer raw extracted text for assets. Other object types use their source/detail tools and prepared metadata gates.',
      summary: 'No asset text state applies to this object type.',
      charCount: 0,
      sourceLabel: '-',
      latestReason: '',
    }
  }

  if (!Object.keys(assetDocumentText).length) {
    return {
      label: 'Asset text state unavailable',
      tone: 'warn',
      detail:
        'The object layer did not return current-version asset text state for this asset. Check the asset version before running source-heavy prompt tests.',
      summary: 'No asset text payload was returned for the selected asset.',
      charCount: 0,
      sourceLabel: '-',
      latestReason: '',
    }
  }

  const normalizedCharCount =
    numberValue(assetDocumentText.normalized_char_count) ?? extractedText.length
  const textExists = assetDocumentText.text_exists === true || normalizedCharCount > 0
  const readableForAi = assetDocumentText.readable_for_ai === true
  const textSource = stringValue(assetDocumentText.text_source, '')
  const latestAttempt = extractionAttempts.length ? asRecord(extractionAttempts[0]) : {}
  const latestReason = assetExtractionReason(latestAttempt)
  const sourceLabel = textSource || stringValue(latestAttempt.source, '-')
  const sourceCopy =
    sourceLabel && sourceLabel !== '-' ? ` from ${formatKeyLabel(sourceLabel)}` : ''

  if (textExists) {
    return {
      label: readableForAi ? 'Object raw text available' : 'Raw text stored, not AI-readable',
      tone: readableForAi ? 'good' : 'warn',
      detail: readableForAi
        ? `The object layer has canonical extracted source text${sourceCopy} for this asset version. Exact claims still require source/detail reads.`
        : `Extracted text exists${sourceCopy}, but this asset is not marked readable for AI. Do not treat it as usable prompt evidence.`,
      summary: `Stored canonical extracted text exists for this asset version (${formatNumber(
        normalizedCharCount
      )} characters).`,
      charCount: normalizedCharCount,
      sourceLabel,
      latestReason,
    }
  }

  const missingReason = latestReason ? ` ${latestReason}.` : ''

  return {
    label: 'No object-layer raw text',
    tone: rawSourceRequired ? 'bad' : 'warn',
    detail: `No canonical extracted text is stored for this asset version.${missingReason}`,
    summary: rawSourceRequired
      ? 'SARA currently needs raw source evidence, but the object layer has no extracted text for this asset.'
      : 'The object layer has no extracted text for this asset.',
    charCount: normalizedCharCount,
    sourceLabel,
    latestReason,
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || body?.message || 'Failed to load Object AI data')
  }

  return response.json()
}

async function postJson<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      ...(await getAuthHeaders()),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const responseBody = await response.json().catch(() => null)
    throw new Error(
      responseBody?.error?.message || responseBody?.message || 'Failed to update Object AI data'
    )
  }

  return response.json()
}

async function patchJson<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'PATCH',
    headers: {
      ...(await getAuthHeaders()),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const responseBody = await response.json().catch(() => null)
    throw new Error(
      responseBody?.error?.message || responseBody?.message || 'Failed to update Object AI data'
    )
  }

  return response.json()
}

function Metric({
  label,
  value,
  help,
  tone = 'default',
}: {
  label: string
  value: string | number
  help?: string
  tone?: OperatorTone
}) {
  return (
    <StatTile
      size="sm"
      label={help ? <LabelWithHelp label={label} help={help} /> : label}
      value={value}
      tone={toneOf(tone)}
    />
  )
}

function RuntimeStatus({
  title,
  enabled,
  detail,
  help,
}: {
  title: string
  enabled: boolean
  detail: string
  help: string
}) {
  return (
    <Card size="sm">
      <div className={cn(ops.lineTop, 'justify-between')}>
        <div className={ops.strong}>
          <LabelWithHelp label={title} help={help} />
        </div>
        <ToneBadge tone={enabled ? 'good' : 'warn'}>{enabled ? 'Live' : 'Disabled'}</ToneBadge>
      </div>
      <p className={cn(ops.text, op.above1)}>{detail}</p>
    </Card>
  )
}

function objectStatusExplanation(
  object: Pick<
    WorkbenchObject,
    'safe_to_answer_from_metadata' | 'detail_required' | 'raw_source_required' | 'missing_tool'
  >,
  runtimeSummary: RuntimeSummary
): { label: string; tone: 'good' | 'warn' | 'bad' | 'info'; detail: string } {
  if (object.missing_tool) {
    return {
      label: 'SARA is blocked: missing detail tool',
      tone: 'bad',
      detail:
        'Prepared metadata says a detail reader is needed, but this object type has no mapped tool yet.',
    }
  }
  if (object.safe_to_answer_from_metadata) {
    return {
      label: 'SARA can answer from metadata',
      tone: 'good',
      detail:
        'The prepared digest and structured facts are enough; SARA does not need to open the source record.',
    }
  }
  if (object.raw_source_required) {
    return {
      label: 'SARA must read raw source',
      tone: 'bad',
      detail:
        'The prepared metadata is only a pointer. SARA needs the original record or extracted source text before answering.',
    }
  }
  if (object.detail_required && !runtimeSummary.prompt_2_live_enabled) {
    return {
      label: 'Needs enrichment, but Prompt 2 is disabled',
      tone: 'warn',
      detail:
        'SARA needs richer prepared metadata or a detail read, but live Prompt 2 enrichment is currently off.',
    }
  }
  if (object.detail_required) {
    return {
      label: 'SARA must open a detail tool',
      tone: 'warn',
      detail:
        'Prepared metadata is useful, but SARA should read object-specific detail before answering.',
    }
  }
  return {
    label: 'Needs admin review',
    tone: 'info',
    detail: 'This object does not have a clear answerability verdict yet.',
  }
}

export default function UnifiedAiSettingsPage() {
  const [summary, setSummary] = useState<PreparedObjectSummary>(EMPTY_SUMMARY)
  const [objectLayerHealth, setObjectLayerHealth] =
    useState<ObjectLayerHealthSummary>(EMPTY_OBJECT_LAYER_HEALTH)
  const [runtimeSummary, setRuntimeSummary] = useState<RuntimeSummary>(EMPTY_RUNTIME_SUMMARY)
  const [typeCoverage, setTypeCoverage] = useState<PreparedObjectTypeCoverage[]>([])
  const [jobs, setJobs] = useState<PreparedObjectJob[]>([])
  const [jobGroups, setJobGroups] = useState<PreparedObjectJobGroup[]>([])
  const [objects, setObjects] = useState<WorkbenchObject[]>([])
  const [promptRevisions, setPromptRevisions] = useState<PromptRevision[]>([])
  const [promptFixtures, setPromptFixtures] = useState<PromptFixture[]>([])
  const [promptEvalRuns, setPromptEvalRuns] = useState<PromptEvalRun[]>([])
  const [promptRuns, setPromptRuns] = useState<ObjectPromptRun[]>([])
  const [promptRunLedger, setPromptRunLedger] = useState<ObjectPromptLedgerEntry[]>([])
  const [toolMapping, setToolMapping] = useState<ToolMappingSummary | null>(null)
  const [promptBackfillPolicy, setPromptBackfillPolicy] =
    useState<ObjectPromptBackfillPolicySettings>(EMPTY_PROMPT_BACKFILL_POLICY)
  const [promptBackfillDefaults, setPromptBackfillDefaults] =
    useState<ObjectPromptBackfillPolicySettings>(EMPTY_PROMPT_BACKFILL_POLICY)
  const [promptBackfillTenantPolicy, setPromptBackfillTenantPolicy] =
    useState<TenantObjectPromptBackfillPolicySettings>(EMPTY_TENANT_PROMPT_BACKFILL_POLICY)
  const [promptBackfillTenantDefaults, setPromptBackfillTenantDefaults] =
    useState<TenantObjectPromptBackfillPolicySettings>(EMPTY_TENANT_PROMPT_BACKFILL_POLICY)
  const [promptBackfillEffectivePolicy, setPromptBackfillEffectivePolicy] =
    useState<EffectiveObjectPromptBackfillPolicySettings>(EMPTY_EFFECTIVE_PROMPT_BACKFILL_POLICY)
  const [promptBackfillEstimate, setPromptBackfillEstimate] =
    useState<ObjectPromptBackfillEstimate>(EMPTY_PROMPT_BACKFILL_ESTIMATE)
  const [promptBackfillDryRun, setPromptBackfillDryRun] = useState<PromptBackfillDryRunPlan | null>(
    null
  )
  const [generatedAt, setGeneratedAt] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [objectsLoading, setObjectsLoading] = useState(false)
  const [promptActionLoading, setPromptActionLoading] = useState(false)
  const [promptBackfillSaving, setPromptBackfillSaving] = useState(false)
  const [promptBackfillTenantSaving, setPromptBackfillTenantSaving] = useState(false)
  const [promptBackfillDryRunLoading, setPromptBackfillDryRunLoading] = useState(false)
  const [promptCanaryStarting, setPromptCanaryStarting] = useState(false)
  const [evalSuiteRunning, setEvalSuiteRunning] = useState(false)
  const [promptBackfillSaved, setPromptBackfillSaved] = useState(false)
  const [promptBackfillTenantSaved, setPromptBackfillTenantSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [objectTypeFilter, setObjectTypeFilter] = useState('')
  const [metadataStatusFilter, setMetadataStatusFilter] = useState('')
  const [objectSearch, setObjectSearch] = useState('')
  const [selectedObjectRefId, setSelectedObjectRefId] = useState<string | null>(null)
  const [inspector, setInspector] = useState<Record<string, unknown> | null>(null)
  const [contextBundle, setContextBundle] = useState<Record<string, unknown> | null>(null)
  const [objectContextPack, setObjectContextPack] = useState<Record<string, unknown> | null>(null)
  const [relationshipGraph, setRelationshipGraph] = useState<Record<string, unknown> | null>(null)
  const [draftRuntime, setDraftRuntime] = useState(LIGHT_GATE_RUNTIME)
  const [draftSystemPrompt, setDraftSystemPrompt] = useState('')
  const [draftUserPrompt, setDraftUserPrompt] = useState('')
  const [draftNotes, setDraftNotes] = useState('')
  const [draftValidation, setDraftValidation] = useState<Record<string, unknown> | null>(null)
  const [evalRevisionId, setEvalRevisionId] = useState('')
  const [evalFixtureId, setEvalFixtureId] = useState('')
  const [realEvalApproval, setRealEvalApproval] = useState('')
  const [evalSuiteApproval, setEvalSuiteApproval] = useState('')
  const [promptCanaryRuntime, setPromptCanaryRuntime] = useState(LIGHT_GATE_RUNTIME)
  const [promptCanaryObjectType, setPromptCanaryObjectType] = useState('')
  const [promptCanarySampleLimit, setPromptCanarySampleLimit] = useState(2)
  const [promptCanaryApproval, setPromptCanaryApproval] = useState('')
  const [promptCanaryLastResult, setPromptCanaryLastResult] = useState<
    PromptCanaryStartResponse['result'] | null
  >(null)
  const [testCaseRuntimeFilter, setTestCaseRuntimeFilter] = useState(LIGHT_GATE_RUNTIME)
  const [expandedTestCaseKey, setExpandedTestCaseKey] = useState<string | null>(null)
  const [activationCandidate, setActivationCandidate] = useState<PromptRevision | null>(null)
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('state')

  const coveragePercent = useMemo(() => {
    if (!summary.total_refs) return '0%'
    const covered = summary.completed_refs + summary.partial_refs
    return `${Math.round((covered / summary.total_refs) * 100)}%`
  }, [summary.completed_refs, summary.partial_refs, summary.total_refs])

  const objectLayerHealthTotals = useMemo(
    () => ({
      missingMetadata: objectLayerHealth.missing_metadata_by_type.reduce(
        (sum, row) => sum + row.count,
        0
      ),
      staleProjection: objectLayerHealth.stale_projection_by_type.reduce(
        (sum, row) => sum + row.count,
        0
      ),
      failedJobs: objectLayerHealth.failed_jobs_by_type.reduce((sum, row) => sum + row.count, 0),
      warnings:
        objectLayerHealth.source_quality_warning_count +
        objectLayerHealth.answerability_warning_count +
        objectLayerHealth.identity_warning_count,
    }),
    [objectLayerHealth]
  )

  const objectTypeOptions = useMemo(
    () => typeCoverage.map((row) => row.object_type).sort((a, b) => a.localeCompare(b)),
    [typeCoverage]
  )

  const activePrompt1 = useMemo(
    () =>
      promptRevisions.find(
        (revision) => revision.runtime_key === LIGHT_GATE_RUNTIME && revision.status === 'active'
      ) ?? null,
    [promptRevisions]
  )

  const activePrompt2 = useMemo(
    () =>
      promptRevisions.find(
        (revision) => revision.runtime_key === AGENTIC_RUNTIME && revision.status === 'active'
      ) ?? null,
    [promptRevisions]
  )

  const promptCanaryEffectiveEnabled =
    promptCanaryRuntime === LIGHT_GATE_RUNTIME
      ? promptBackfillEffectivePolicy.prompt_1_canary_enabled
      : promptBackfillEffectivePolicy.prompt_2_canary_enabled

  const activeCanaryRevision =
    promptCanaryRuntime === LIGHT_GATE_RUNTIME ? activePrompt1 : activePrompt2

  const promptCanaryDryRunGroup = promptCanaryObjectType
    ? (promptBackfillDryRun?.groups.find((group) => group.object_type === promptCanaryObjectType) ??
      null)
    : null

  const promptCanaryCandidateCount = promptCanaryDryRunGroup
    ? promptCanaryDryRunGroup.new_candidate_count
    : (promptBackfillDryRun?.totals.selected_count ?? 0)

  const draftRuntimeDefaults = useMemo(() => {
    if (draftRuntime === AGENTIC_RUNTIME) {
      return {
        output_schema_version: 'prepared_metadata_agentic_enrichment_v1',
        tool_scope_key: 'prepared_metadata.agentic_enrichment.read_only',
      }
    }
    return {
      output_schema_version: 'prepared_metadata_light_gate_v1',
      tool_scope_key: 'prepared_metadata.light_gate.no_tools',
    }
  }, [draftRuntime])

  const evalRevisionOptions = useMemo(
    () =>
      promptRevisions.filter(
        (revision) => revision.status === 'draft' || revision.status === 'active'
      ),
    [promptRevisions]
  )

  const selectedEvalRevision = useMemo(
    () => evalRevisionOptions.find((revision) => revision.id === evalRevisionId) ?? null,
    [evalRevisionId, evalRevisionOptions]
  )

  const evalFixtureOptions = useMemo(() => {
    if (!selectedEvalRevision) return promptFixtures
    return promptFixtures.filter(
      (fixture) => fixture.runtime_key === selectedEvalRevision.runtime_key
    )
  }, [promptFixtures, selectedEvalRevision])

  const testCaseGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string
        runtime_key: string
        recipe_key: string
        purpose: string
        fixtures: PromptFixture[]
      }
    >()
    for (const fixture of promptFixtures.filter(
      (item) => item.runtime_key === testCaseRuntimeFilter
    )) {
      const key = `${fixture.runtime_key}:${fixture.recipe_key}`
      const group = groups.get(key)
      if (group) {
        group.fixtures.push(fixture)
      } else {
        groups.set(key, {
          key,
          runtime_key: fixture.runtime_key,
          recipe_key: fixture.recipe_key,
          purpose: recipePurpose(fixture.recipe_key, fixture.name),
          fixtures: [fixture],
        })
      }
    }
    return Array.from(groups.values()).sort((a, b) => a.purpose.localeCompare(b.purpose))
  }, [promptFixtures, testCaseRuntimeFilter])

  const issueGroups = useMemo(
    () =>
      jobGroups.filter(
        (group) =>
          group.status === 'failed' ||
          group.status === 'pending' ||
          (group.status === 'skipped' && !group.expected)
      ),
    [jobGroups]
  )

  const expectedSkippedGroups = runtimeSummary.expected_skipped_jobs_by_reason

  const selectedObject = useMemo(
    () => objects.find((object) => object.object_ref_id === selectedObjectRefId) ?? null,
    [objects, selectedObjectRefId]
  )

  const loadObjects = async () => {
    setObjectsLoading(true)
    try {
      const params = new URLSearchParams()
      params.set('limit', '75')
      if (objectTypeFilter) params.set('object_type', objectTypeFilter)
      if (metadataStatusFilter) params.set('metadata_status', metadataStatusFilter)
      if (objectSearch.trim()) params.set('q', objectSearch.trim())
      const response = await fetchJson<WorkbenchObjectsResponse>(
        `/api/prepared-objects/admin/workbench/objects?${params.toString()}`
      )
      setObjects(response.objects)
    } finally {
      setObjectsLoading(false)
    }
  }

  const loadPromptRuns = async () => {
    const response = await fetchJson<ObjectPromptRunsResponse>(
      '/api/prepared-objects/admin/prompt-runs?limit=25'
    )
    setPromptRuns(response.runs)
    setPromptRunLedger(response.ledger_entries)
  }

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const [
        summaryResponse,
        jobsResponse,
        revisionsResponse,
        fixturesResponse,
        evalsResponse,
        toolResponse,
        promptBackfillResponse,
        promptRunsResponse,
      ] = await Promise.all([
        fetchJson<SummaryResponse>('/api/prepared-objects/admin/summary'),
        fetchJson<JobsResponse>('/api/prepared-objects/admin/jobs?limit=25'),
        fetchJson<PromptRevisionsResponse>('/api/prepared-objects/admin/prompts/revisions'),
        fetchJson<PromptFixturesResponse>('/api/prepared-objects/admin/prompts/fixtures'),
        fetchJson<PromptEvalsResponse>('/api/prepared-objects/admin/prompts/evals?limit=100'),
        fetchJson<ToolMappingSummary>('/api/prepared-objects/admin/workbench/tool-mapping'),
        fetchJson<ObjectPromptBackfillPolicyResponse>('/api/users/settings/object-prompt-backfill'),
        fetchJson<ObjectPromptRunsResponse>('/api/prepared-objects/admin/prompt-runs?limit=25'),
      ])

      setSummary(summaryResponse.summary)
      setObjectLayerHealth(summaryResponse.object_layer_health ?? EMPTY_OBJECT_LAYER_HEALTH)
      setRuntimeSummary(summaryResponse.runtime_summary ?? EMPTY_RUNTIME_SUMMARY)
      setTypeCoverage(summaryResponse.by_object_type ?? [])
      setJobs(jobsResponse.jobs)
      setJobGroups(jobsResponse.groups ?? summaryResponse.job_groups ?? [])
      setPromptRevisions(revisionsResponse.revisions)
      setPromptFixtures(fixturesResponse.fixtures)
      setPromptEvalRuns(evalsResponse.eval_runs)
      setPromptRuns(promptRunsResponse.runs)
      setPromptRunLedger(promptRunsResponse.ledger_entries)
      setToolMapping(toolResponse)
      setPromptBackfillPolicy(promptBackfillResponse.settings)
      setPromptBackfillDefaults(promptBackfillResponse.defaults)
      setPromptBackfillTenantPolicy(
        promptBackfillResponse.tenant_policy ?? EMPTY_TENANT_PROMPT_BACKFILL_POLICY
      )
      setPromptBackfillTenantDefaults(
        promptBackfillResponse.tenant_defaults ?? EMPTY_TENANT_PROMPT_BACKFILL_POLICY
      )
      setPromptBackfillEffectivePolicy(
        promptBackfillResponse.effective_policy ?? EMPTY_EFFECTIVE_PROMPT_BACKFILL_POLICY
      )
      setPromptBackfillEstimate(promptBackfillResponse.estimate)
      setEvalRevisionId((current) => current || revisionsResponse.revisions[0]?.id || '')
      setEvalFixtureId((current) => current || fixturesResponse.fixtures[0]?.id || '')
      setGeneratedAt(summaryResponse.generated_at)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Object AI workbench')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  useEffect(() => {
    void loadObjects().catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to load prepared objects')
    })
  }, [])

  useEffect(() => {
    if (!evalFixtureOptions.length) {
      setEvalFixtureId('')
      return
    }
    if (!evalFixtureOptions.some((fixture) => fixture.id === evalFixtureId)) {
      setEvalFixtureId(evalFixtureOptions[0].id)
    }
  }, [evalFixtureId, evalFixtureOptions])

  const openObject = async (objectRefId: string) => {
    setSelectedObjectRefId(objectRefId)
    setError(null)
    try {
      const [inspectorResponse, contextResponse, packResponse, graphResponse] = await Promise.all([
        fetchJson<{ inspector: Record<string, unknown> }>(
          `/api/prepared-objects/admin/workbench/objects/${objectRefId}`
        ),
        fetchJson<{ exact_tool_result: Record<string, unknown> }>(
          `/api/prepared-objects/admin/workbench/context-bundle?object_ref_id=${objectRefId}`
        ),
        fetchJson<{ context_pack: Record<string, unknown> }>(
          `/api/prepared-objects/${objectRefId}/context-pack?recipe_key=ui_inspector_pack&runtime=ui&limit=50`
        ),
        fetchJson<Record<string, unknown>>(
          `/api/prepared-objects/${objectRefId}/relationship-graph?limit=50`
        ),
      ])
      setInspector(inspectorResponse.inspector)
      setContextBundle(contextResponse.exact_tool_result)
      setObjectContextPack(packResponse.context_pack)
      setRelationshipGraph(graphResponse)
      setActiveTab('inspector')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect prepared object')
    }
  }

  const createDraft = async () => {
    setPromptActionLoading(true)
    setError(null)
    try {
      await postJson('/api/prepared-objects/admin/prompts/revisions/draft', {
        runtime_key: draftRuntime,
        system_prompt_template: draftSystemPrompt || undefined,
        user_prompt_template: draftUserPrompt || undefined,
        output_schema_version: draftRuntimeDefaults.output_schema_version,
        tool_scope_key: draftRuntimeDefaults.tool_scope_key,
        notes: draftNotes || null,
      })
      setDraftSystemPrompt('')
      setDraftUserPrompt('')
      setDraftNotes('')
      setDraftValidation(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create draft')
    } finally {
      setPromptActionLoading(false)
    }
  }

  const validateDraft = async () => {
    setPromptActionLoading(true)
    setError(null)
    try {
      const result = await postJson<Record<string, unknown>>(
        '/api/prepared-objects/admin/prompts/revisions/validate',
        {
          runtime_key: draftRuntime,
          system_prompt_template: draftSystemPrompt || undefined,
          user_prompt_template: draftUserPrompt || undefined,
          output_schema_version: draftRuntimeDefaults.output_schema_version,
          tool_scope_key: draftRuntimeDefaults.tool_scope_key,
          notes: draftNotes || null,
        }
      )
      setDraftValidation(result)
    } catch (err) {
      setDraftValidation(null)
      setError(err instanceof Error ? err.message : 'Failed to validate draft')
    } finally {
      setPromptActionLoading(false)
    }
  }

  const confirmActivateDraft = async () => {
    if (!activationCandidate) return
    setPromptActionLoading(true)
    setError(null)
    try {
      await postJson(
        `/api/prepared-objects/admin/prompts/revisions/${activationCandidate.id}/activate`
      )
      setActivationCandidate(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to activate draft')
    } finally {
      setPromptActionLoading(false)
    }
  }

  const editAsDraft = (revision: PromptRevision) => {
    setDraftRuntime(revision.runtime_key)
    setDraftSystemPrompt(revision.system_prompt_template)
    setDraftUserPrompt(revision.user_prompt_template)
    setDraftNotes(revision.notes ?? '')
    setDraftValidation(null)
  }

  const runEval = async (evalMode: 'dry_fixture' | 'real_fixture_llm') => {
    if (!evalRevisionId || !evalFixtureId) return
    setPromptActionLoading(true)
    setError(null)
    try {
      await postJson('/api/prepared-objects/admin/prompts/evals', {
        prompt_revision_id: evalRevisionId,
        fixture_id: evalFixtureId,
        eval_mode: evalMode,
        approval: evalMode === 'real_fixture_llm' ? realEvalApproval : undefined,
      })
      if (evalMode === 'real_fixture_llm') setRealEvalApproval('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run eval')
    } finally {
      setPromptActionLoading(false)
    }
  }

  const runEvalSuite = async (evalMode: 'dry_fixture' | 'real_fixture_llm') => {
    if (!evalRevisionId) return
    setEvalSuiteRunning(true)
    setError(null)
    try {
      await postJson<PromptEvalBatchResponse>('/api/prepared-objects/admin/prompts/evals/batch', {
        prompt_revision_id: evalRevisionId,
        eval_mode: evalMode,
        approval: evalMode === 'real_fixture_llm' ? evalSuiteApproval : undefined,
        max_fixtures: 25,
      })
      if (evalMode === 'real_fixture_llm') setEvalSuiteApproval('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run eval suite')
    } finally {
      setEvalSuiteRunning(false)
    }
  }

  const revisionEvalSummary = (revision: PromptRevision) => {
    const runs = promptEvalRuns.filter((run) => run.prompt_revision_id === revision.id)
    const passed = runs.filter((run) => run.passed).length
    return { total: runs.length, passed, failed: runs.length - passed }
  }

  const activeForRuntime = (runtimeKey: string) =>
    runtimeKey === LIGHT_GATE_RUNTIME ? activePrompt1 : activePrompt2

  const liveForRuntime = (runtimeKey: string) =>
    runtimeKey === LIGHT_GATE_RUNTIME
      ? runtimeSummary.prompt_1_live_enabled
      : runtimeSummary.prompt_2_live_enabled

  const estimateByObjectType = (objectType: PromptBackfillObjectFamilyKey) =>
    promptBackfillEstimate.by_object_type.find((row) => row.object_type === objectType) ?? null

  const setPromptBackfillScope = (
    objectType: PromptBackfillScopeKey,
    patch: Partial<PromptBackfillScopeSetting>
  ) => {
    setPromptBackfillSaved(false)
    setPromptBackfillPolicy((current) => ({
      ...current,
      object_scopes: {
        ...current.object_scopes,
        [objectType]: {
          ...current.object_scopes[objectType],
          ...patch,
        },
      },
    }))
  }

  const setPromptBackfillCalendar = (
    patch: Partial<ObjectPromptBackfillPolicySettings['calendar']>
  ) => {
    setPromptBackfillSaved(false)
    setPromptBackfillPolicy((current) => ({
      ...current,
      calendar: {
        ...current.calendar,
        ...patch,
      },
    }))
  }

  const setPromptBackfillTenantScope = (
    objectType: PromptBackfillObjectFamilyKey,
    patch: Partial<TenantPromptBackfillScopeSetting>
  ) => {
    setPromptBackfillTenantSaved(false)
    setPromptBackfillTenantPolicy((current) => ({
      ...current,
      object_scopes: {
        ...current.object_scopes,
        [objectType]: {
          ...current.object_scopes[objectType],
          ...patch,
        },
      },
    }))
  }

  const setPromptBackfillTenantCalendar = (
    patch: Partial<TenantObjectPromptBackfillPolicySettings['calendar']>
  ) => {
    setPromptBackfillTenantSaved(false)
    setPromptBackfillTenantPolicy((current) => ({
      ...current,
      calendar: {
        ...current.calendar,
        ...patch,
      },
    }))
  }

  const toggleCalendarTrigger = (trigger: CalendarNewDatasetTrigger) => {
    const selected = promptBackfillPolicy.calendar.create_new_dataset_on.includes(trigger)
    setPromptBackfillCalendar({
      create_new_dataset_on: selected
        ? promptBackfillPolicy.calendar.create_new_dataset_on.filter((item) => item !== trigger)
        : [...promptBackfillPolicy.calendar.create_new_dataset_on, trigger],
    })
  }

  const savePromptBackfillPolicy = async () => {
    setPromptBackfillSaving(true)
    setPromptBackfillSaved(false)
    setError(null)
    try {
      const response = await patchJson<{
        settings: ObjectPromptBackfillPolicySettings
        tenant_policy: TenantObjectPromptBackfillPolicySettings
        effective_policy: EffectiveObjectPromptBackfillPolicySettings
        estimate: ObjectPromptBackfillEstimate
      }>(
        '/api/users/settings/object-prompt-backfill',
        promptBackfillPolicy as unknown as Record<string, unknown>
      )
      setPromptBackfillPolicy(response.settings)
      setPromptBackfillTenantPolicy(response.tenant_policy)
      setPromptBackfillEffectivePolicy(response.effective_policy)
      setPromptBackfillEstimate(response.estimate)
      setPromptBackfillDryRun(null)
      setPromptBackfillSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save prompt backfill policy')
    } finally {
      setPromptBackfillSaving(false)
    }
  }

  const resetPromptBackfillPolicy = () => {
    setPromptBackfillSaved(false)
    setPromptBackfillPolicy(promptBackfillDefaults)
  }

  const savePromptBackfillTenantPolicy = async () => {
    setPromptBackfillTenantSaving(true)
    setPromptBackfillTenantSaved(false)
    setError(null)
    try {
      const tenantResponse = await patchJson<{
        settings: TenantObjectPromptBackfillPolicySettings
      }>(
        '/api/settings/object-prompt-backfill-policy',
        promptBackfillTenantPolicy as unknown as Record<string, unknown>
      )
      const userResponse = await fetchJson<ObjectPromptBackfillPolicyResponse>(
        '/api/users/settings/object-prompt-backfill'
      )
      setPromptBackfillTenantPolicy(tenantResponse.settings)
      setPromptBackfillPolicy(userResponse.settings)
      setPromptBackfillEffectivePolicy(
        userResponse.effective_policy ?? EMPTY_EFFECTIVE_PROMPT_BACKFILL_POLICY
      )
      setPromptBackfillEstimate(userResponse.estimate)
      setPromptBackfillDryRun(null)
      setPromptBackfillTenantSaved(true)
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to save tenant prompt backfill guardrails'
      )
    } finally {
      setPromptBackfillTenantSaving(false)
    }
  }

  const resetPromptBackfillTenantPolicy = () => {
    setPromptBackfillTenantSaved(false)
    setPromptBackfillTenantPolicy(promptBackfillTenantDefaults)
  }

  const runPromptBackfillDryRun = async () => {
    setPromptBackfillDryRunLoading(true)
    setError(null)
    try {
      const response = await postJson<PromptBackfillDryRunResponse>(
        '/api/prepared-objects/admin/prompt-backfill/dry-run',
        { sample_limit_per_family: 8 }
      )
      setPromptBackfillDryRun(response.dry_run)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to build prompt backfill dry-run')
    } finally {
      setPromptBackfillDryRunLoading(false)
    }
  }

  const startPromptCanary = async () => {
    setPromptCanaryStarting(true)
    setError(null)
    setPromptCanaryLastResult(null)
    try {
      const response = await postJson<PromptCanaryStartResponse>(
        '/api/prepared-objects/admin/prompt-backfill/start',
        {
          runtime_key: promptCanaryRuntime,
          object_type: promptCanaryObjectType || null,
          sample_limit: promptCanarySampleLimit,
          dry_run_plan_hash: promptBackfillDryRun?.plan_hash ?? null,
          approval: promptCanaryApproval,
          execute_model: true,
        }
      )
      setPromptCanaryLastResult(response.result)
      setPromptCanaryApproval('')
      await Promise.all([loadPromptRuns(), runPromptBackfillDryRun()])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start prompt canary')
    } finally {
      setPromptCanaryStarting(false)
    }
  }

  const tabs = useMemo(
    () => [
      {
        key: 'state' as const,
        label: 'State',
        description: 'What is running, disabled, expected, or broken.',
      },
      {
        key: 'policy' as const,
        label: 'Policy',
        description: `${formatNumber(promptBackfillEstimate.estimated_total_candidates)} estimated prompt-backfill candidates.`,
      },
      {
        key: 'objects' as const,
        label: 'Objects',
        description: `${formatNumber(typeCoverage.length)} types, ${formatNumber(objects.length)} visible objects.`,
      },
      {
        key: 'issues' as const,
        label: 'Issues',
        description: `${formatNumber(issueGroups.length)} review groups, ${formatNumber(expectedSkippedGroups.reduce((sum, item) => sum + item.count, 0))} expected skips.`,
      },
      {
        key: 'prompt_lab' as const,
        label: 'Prompt Lab',
        description: `${formatNumber(promptRevisions.length)} revisions, ${formatNumber(testCaseGroups.length)} test cases.`,
      },
      {
        key: 'inspector' as const,
        label: 'Inspector',
        description: selectedObjectRefId
          ? `Selected ref ${compactId(selectedObjectRefId)}.`
          : 'Select an object to inspect details.',
      },
      {
        key: 'debug' as const,
        label: 'Debug',
        description: `${formatNumber(toolMapping?.missing_tool_count ?? 0)} missing tool mappings.`,
      },
    ],
    [
      expectedSkippedGroups,
      issueGroups.length,
      objects.length,
      promptRevisions.length,
      promptBackfillEstimate.estimated_total_candidates,
      selectedObjectRefId,
      testCaseGroups.length,
      toolMapping?.missing_tool_count,
      typeCoverage.length,
    ]
  )

  const renderAtAGlance = () => (
    <Card size="md">
      <div className={op.glance}>
        <div className={op.fact}>
          <span className={ops.meta}>Running</span>
          <span className={ops.strong}>
            {runtimeSummary.deterministic_metadata_enabled
              ? 'Deterministic metadata'
              : 'No metadata runtime'}
          </span>
        </div>
        <div className={op.fact}>
          <span className={ops.meta}>Disabled</span>
          <span className={ops.strong}>Prompt 1 and Prompt 2 live execution</span>
        </div>
        <div className={op.fact}>
          <span className={ops.meta}>Expected</span>
          <span className={ops.strong}>{`${formatNumber(
            expectedSkippedGroups.reduce((sum, item) => sum + item.count, 0)
          )} skipped Prompt 2 jobs`}</span>
        </div>
        <div className={op.fact}>
          <span className={ops.meta}>Needs attention</span>
          <span className={ops.strong}>{`${formatNumber(issueGroups.length)} issue groups`}</span>
        </div>
      </div>
    </Card>
  )

  const renderTabs = (firstLoad: boolean) => (
    <Tabs
      size="sm"
      variant="enclosed"
      value={activeTab}
      onValueChange={(next) => setActiveTab(next as WorkbenchTab)}
    >
      <TabsList aria-label="Object AI Workbench" className={op.tabGrid}>
        {tabs.map((tab) => (
          <TabsTrigger key={tab.key} value={tab.key} className={op.tabTile}>
            <span className={op.tabText}>
              <span>{tab.label}</span>
              <span className={cn(ops.meta, op.tabDescription)}>{tab.description}</span>
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={activeTab}>
        {firstLoad ? <LoadingRows label="Object AI Workbench" rows={6} /> : renderActiveTab()}
      </TabsContent>
    </Tabs>
  )

  const renderActiveTab = () => {
    switch (activeTab) {
      case 'policy':
        return renderPromptBackfillPolicy()
      case 'objects':
        return renderObjectCoverage()
      case 'issues':
        return renderIssues()
      case 'prompt_lab':
        return renderPromptLab()
      case 'inspector':
        return renderObjectInspector()
      case 'debug':
        return renderToolMapping()
      case 'state':
      default:
        return (
          <div className={ops.stackLoose}>
            {renderExplanationPanel()}
            {renderSystemState()}
          </div>
        )
    }
  }

  const renderExplanationPanel = () => (
    <Alert
      tone="info"
      icon="status.info"
      title="Object AI prepares metadata so SARA can answer faster and safer."
    >
      <div className={cn(ops.stackTight, 'mt-1')}>
        <p>
          Deterministic metadata is currently{' '}
          {runtimeSummary.deterministic_metadata_enabled ? 'active' : 'disabled'}.
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong className={op.emphasis}>Prompt 1</strong> is a metadata-only gate and is not
            live unless explicitly enabled.
          </li>
          <li>
            <strong className={op.emphasis}>Prompt 2</strong> is full enrichment and is currently
            disabled.
          </li>
          <li>Skipped Prompt 2 jobs are expected while Prompt 2 is disabled.</li>
        </ul>
      </div>
    </Alert>
  )

  const renderSystemState = () => (
    <PanelCard size="lg" title="System State" icon="entity.memory" id="system-state">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Metric label="Object refs" value={formatNumber(summary.total_refs)} />
        <Metric label="Prepared coverage" value={coveragePercent} tone="good" />
        <Metric label="Needs attention" value={formatNumber(issueGroups.length)} tone="warn" />
        <Metric
          label="Expected skipped"
          value={formatNumber(expectedSkippedGroups.reduce((sum, item) => sum + item.count, 0))}
          help={HELP_TEXT.skipped}
          tone="info"
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <RuntimeStatus
          title="Deterministic metadata"
          enabled={runtimeSummary.deterministic_metadata_enabled}
          detail={
            runtimeSummary.deterministic_metadata_enabled
              ? 'Prepared metadata is being produced without live prompt execution.'
              : 'Deterministic prepared metadata is disabled.'
          }
          help={HELP_TEXT.safeFromMetadata}
        />
        <RuntimeStatus
          title="Prompt 1 live runtime"
          enabled={runtimeSummary.prompt_1_live_enabled}
          detail="Drafts, active revisions, and test cases exist. Live object execution is not enabled."
          help={HELP_TEXT.prompt1}
        />
        <RuntimeStatus
          title="Prompt 2 live runtime"
          enabled={runtimeSummary.prompt_2_live_enabled}
          detail="Full enrichment remains disabled, so Prompt 2 skips are expected."
          help={HELP_TEXT.prompt2}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Metric
          label="Missing metadata"
          value={formatNumber(objectLayerHealthTotals.missingMetadata)}
          tone={objectLayerHealthTotals.missingMetadata > 0 ? 'warn' : 'good'}
        />
        <Metric
          label="Stale projections"
          value={formatNumber(objectLayerHealthTotals.staleProjection)}
          tone={objectLayerHealthTotals.staleProjection > 0 ? 'warn' : 'good'}
        />
        <Metric
          label="Failed jobs"
          value={formatNumber(objectLayerHealthTotals.failedJobs)}
          tone={objectLayerHealthTotals.failedJobs > 0 ? 'bad' : 'good'}
        />
        <Metric
          label="Open candidates"
          value={formatNumber(objectLayerHealth.relation_candidate_count)}
          tone={objectLayerHealth.relation_candidate_count > 0 ? 'info' : 'good'}
        />
        <Metric
          label="Source/extraction warnings"
          value={formatNumber(
            objectLayerHealthTotals.warnings + objectLayerHealth.extraction_failure_count
          )}
          tone={
            objectLayerHealthTotals.warnings + objectLayerHealth.extraction_failure_count > 0
              ? 'warn'
              : 'good'
          }
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card size="sm">
          <div className={ops.strong}>
            <LabelWithHelp label="Active Prompt 1" help={HELP_TEXT.activePrompt} />
          </div>
          <div className={cn(ops.text, op.above2, 'flex flex-wrap items-center gap-2')}>
            <ToneBadge tone={activePrompt1 ? 'good' : 'warn'}>
              {activePrompt1 ? `v${activePrompt1.version}` : 'No active revision'}
            </ToneBadge>
            <ToneBadge
              tone={runtimeSummary.prompt_1_live_enabled ? 'good' : 'warn'}
              help={{ title: 'Live runtime disabled', body: HELP_TEXT.liveRuntime }}
            >
              Live runtime disabled
            </ToneBadge>
          </div>
        </Card>
        <Card size="sm">
          <div className={ops.strong}>
            <LabelWithHelp label="Active Prompt 2" help={HELP_TEXT.activePrompt} />
          </div>
          <div className={cn(ops.text, op.above2, 'flex flex-wrap items-center gap-2')}>
            <ToneBadge tone={activePrompt2 ? 'good' : 'warn'}>
              {activePrompt2 ? `v${activePrompt2.version}` : 'No active revision'}
            </ToneBadge>
            <ToneBadge
              tone={runtimeSummary.prompt_2_live_enabled ? 'good' : 'warn'}
              help={{ title: 'Live runtime disabled', body: HELP_TEXT.liveRuntime }}
            >
              Live runtime disabled
            </ToneBadge>
          </div>
        </Card>
      </div>
    </PanelCard>
  )

  const renderPromptBackfillPolicy = () => (
    <PanelCard
      size="lg"
      title="Prompt Backfill Policy"
      icon="navigation.approvals"
      id="prompt-backfill-policy"
    >
      <div className={op.columnsSide}>
        <div className="space-y-4">
          <Alert
            tone="warning"
            role="note"
            icon="status.warning"
            title="Prompt canaries are guarded and review-first."
            description="Save guardrails, run a dry-run preview, then start a tiny canary. Saving this policy never queues prompt work, and prompt-derived output stays in reviewable prepared-object tables."
          />

          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            <Metric
              label="Effective state"
              value={promptBackfillEffectivePolicy.enabled ? 'Enabled' : 'Off'}
              tone={promptBackfillEffectivePolicy.enabled ? 'warn' : 'good'}
            />
            <Metric
              label="Estimated candidates"
              value={formatNumber(promptBackfillEstimate.estimated_total_candidates)}
              tone="info"
            />
            <Metric
              label="Daily job limit"
              value={formatNumber(promptBackfillEffectivePolicy.max_jobs_per_day)}
            />
            <Metric
              label="Dry-run gate"
              value={promptBackfillEffectivePolicy.dry_run_required ? 'Required' : 'Optional'}
              tone={promptBackfillEffectivePolicy.dry_run_required ? 'good' : 'warn'}
            />
            <Metric
              label="Prompt 1 canary"
              value={promptBackfillEffectivePolicy.prompt_1_canary_enabled ? 'Ready' : 'Locked'}
              tone={promptBackfillEffectivePolicy.prompt_1_canary_enabled ? 'info' : 'warn'}
            />
            <Metric
              label="Prompt 2 canary"
              value={promptBackfillEffectivePolicy.prompt_2_canary_enabled ? 'Ready' : 'Locked'}
              tone={promptBackfillEffectivePolicy.prompt_2_canary_enabled ? 'info' : 'warn'}
            />
          </div>

          <Card size="sm">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0">
                <h3 className={ops.strong}>Tenant guardrails</h3>
                <p className={cn(ops.text, op.above1)}>
                  These are the hard limits. User preferences can only narrow them, never exceed
                  them.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <ToneBadge tone={promptBackfillTenantPolicy.enabled ? 'warn' : 'good'}>
                  Tenant {promptBackfillTenantPolicy.enabled ? 'allows planning' : 'disabled'}
                </ToneBadge>
                <ToneBadge
                  tone={
                    promptBackfillEffectivePolicy.include_raw_source_by_default ? 'bad' : 'good'
                  }
                >
                  Raw source{' '}
                  {promptBackfillEffectivePolicy.include_raw_source_by_default ? 'allowed' : 'off'}
                </ToneBadge>
              </div>
            </div>
            <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {PROMPT_BACKFILL_OBJECT_FAMILY_KEYS.map((objectType) => {
                const tenantScope = promptBackfillTenantPolicy.object_scopes[objectType]
                const effectiveScope = promptBackfillEffectivePolicy.object_scopes[objectType]
                return (
                  <Card size="sm" key={objectType}>
                    <CheckRow
                      checked={tenantScope.enabled}
                      onChange={(checked) =>
                        setPromptBackfillTenantScope(objectType, {
                          enabled: checked,
                        })
                      }
                    >
                      <span className={cn(ops.strong, 'block')}>
                        {PROMPT_BACKFILL_OBJECT_FAMILY_COPY[objectType]}
                      </span>
                      <span className={cn(ops.meta, op.above1, 'block')}>
                        Effective: {effectiveScope?.enabled ? 'allowed' : 'blocked'}
                        {effectiveScope?.capped_by_tenant ? ' · user window capped' : ''}
                      </span>
                    </CheckRow>
                    <Field label="Max months" className="mt-3">
                      <Input
                        size="sm"
                        type="number"
                        min={1}
                        max={120}
                        value={tenantScope.max_lookback_months}
                        onChange={(event) =>
                          setPromptBackfillTenantScope(objectType, {
                            max_lookback_months: Number(event.target.value),
                          })
                        }
                      />
                    </Field>
                  </Card>
                )
              })}
            </div>
          </Card>

          <Card size="sm">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="min-w-0">
                <h3 className={ops.strong}>Historical source windows</h3>
                <p className={cn(ops.text, op.above1)}>
                  Months define the oldest source records a future prompt backfill may consider.
                </p>
              </div>
              <span className={cn(ops.meta, ops.nowrap)}>
                Estimate generated {formatDate(promptBackfillEstimate.generated_at)}
              </span>
            </div>

            <div className="mt-4 space-y-3">
              {PROMPT_BACKFILL_SCOPE_KEYS.map((scopeKey) => {
                const scope = promptBackfillPolicy.object_scopes[scopeKey]
                const effectiveScope = promptBackfillEffectivePolicy.object_scopes[scopeKey]
                const copy = PROMPT_BACKFILL_SCOPE_COPY[scopeKey]
                const estimate = estimateByObjectType(scopeKey)
                return (
                  <Card size="sm" key={scopeKey} className={op.scopeRow}>
                    <CheckRow
                      checked={scope.enabled}
                      onChange={(checked) => setPromptBackfillScope(scopeKey, { enabled: checked })}
                    >
                      <span className={cn(ops.strong, 'block')}>{copy.label}</span>
                      <span className={cn(ops.text, op.above1, 'block')}>{copy.detail}</span>
                      <span className={cn(ops.meta, op.above1, 'block')}>
                        Effective: {effectiveScope?.enabled ? 'allowed' : 'blocked'}
                        {effectiveScope?.capped_by_tenant
                          ? ` · capped at ${effectiveScope.tenant_max_lookback_months} months`
                          : ''}
                      </span>
                    </CheckRow>
                    <Field label="Months back">
                      <Input
                        size="sm"
                        type="number"
                        min={1}
                        max={120}
                        value={scope.lookback_months}
                        onChange={(event) =>
                          setPromptBackfillScope(scopeKey, {
                            lookback_months: Number(event.target.value),
                          })
                        }
                      />
                    </Field>
                    <div className="min-w-0">
                      <div className={ops.meta}>Oldest source</div>
                      <div className={cn(ops.text, op.above1)}>
                        {formatDate(estimate?.cutoff_at)}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className={ops.meta}>Estimate</div>
                      <div className={cn(ops.strong, op.above1)}>
                        {formatNumber(estimate?.estimated_candidates)}
                      </div>
                    </div>
                  </Card>
                )
              })}
            </div>
          </Card>

          <Card size="sm">
            <div className="mb-3 flex items-center gap-2">
              <SaraIcon name="field.startDate" size="md" decorative />
              <h3 className={ops.strong}>Calendar recurrence and duplicate policy</h3>
            </div>
            <div className="grid gap-3 xl:grid-cols-2">
              <SelectField
                label="Metadata reuse model"
                value={promptBackfillPolicy.calendar.recurrence_metadata_policy}
                onValueChange={(value) =>
                  setPromptBackfillCalendar({
                    recurrence_metadata_policy: value as CalendarRecurrenceMetadataPolicy,
                  })
                }
                options={[
                  {
                    value: 'per_occurrence_with_series_cache',
                    label: 'Per event, reuse unchanged series intelligence',
                  },
                  { value: 'per_occurrence_only', label: 'Per event only, no series reuse' },
                ]}
              />
              <div className="grid gap-2">
                <CheckRow
                  framed
                  checked={promptBackfillPolicy.calendar.reuse_when_fingerprint_unchanged}
                  onChange={(checked) =>
                    setPromptBackfillCalendar({
                      reuse_when_fingerprint_unchanged: checked,
                    })
                  }
                >
                  Reuse series-level intelligence only when the calendar fingerprint is unchanged.
                </CheckRow>
                <CheckRow
                  framed
                  checked={promptBackfillPolicy.calendar.tie_notes_to_event_instance}
                  onChange={(checked) =>
                    setPromptBackfillCalendar({
                      tie_notes_to_event_instance: checked,
                    })
                  }
                >
                  Keep notes, outcomes, attachments, and decisions tied to the exact event
                  occurrence.
                </CheckRow>
              </div>
            </div>
            <div className="mt-4">
              <div className={cn(ops.meta, op.below2)}>
                Create a new event dataset when these change
              </div>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {CALENDAR_NEW_DATASET_TRIGGERS.map((trigger) => (
                  <CheckRow
                    key={trigger}
                    framed
                    checked={promptBackfillPolicy.calendar.create_new_dataset_on.includes(trigger)}
                    onChange={() => toggleCalendarTrigger(trigger)}
                  >
                    {CALENDAR_TRIGGER_COPY[trigger]}
                  </CheckRow>
                ))}
              </div>
            </div>
            <Card size="sm" className="mt-4">
              <div className={cn(ops.meta, op.below2)}>Tenant-required dataset triggers</div>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {CALENDAR_NEW_DATASET_TRIGGERS.map((trigger) => (
                  <CheckRow
                    key={trigger}
                    checked={promptBackfillTenantPolicy.calendar.required_new_dataset_on.includes(
                      trigger
                    )}
                    onChange={() => {
                      const selected =
                        promptBackfillTenantPolicy.calendar.required_new_dataset_on.includes(
                          trigger
                        )
                      setPromptBackfillTenantCalendar({
                        required_new_dataset_on: selected
                          ? promptBackfillTenantPolicy.calendar.required_new_dataset_on.filter(
                              (item) => item !== trigger
                            )
                          : [
                              ...promptBackfillTenantPolicy.calendar.required_new_dataset_on,
                              trigger,
                            ],
                      })
                    }}
                  >
                    {CALENDAR_TRIGGER_COPY[trigger]}
                  </CheckRow>
                ))}
              </div>
            </Card>
          </Card>
        </div>

        <div className="space-y-4">
          <Card size="sm">
            <div className="mb-3 flex items-center gap-2">
              <SaraIcon name="action.display" size="md" decorative />
              <h3 className={ops.strong}>Safety limits</h3>
            </div>
            <div className="space-y-3">
              <CheckRow
                framed
                checked={promptBackfillTenantPolicy.enabled}
                onChange={(checked) => {
                  setPromptBackfillTenantSaved(false)
                  setPromptBackfillTenantPolicy((current) => ({
                    ...current,
                    enabled: checked,
                  }))
                }}
              >
                Tenant guardrail allows future prompt-backfill planning.
              </CheckRow>
              <CheckRow
                checked={promptBackfillPolicy.enabled}
                onChange={(checked) => {
                  setPromptBackfillSaved(false)
                  setPromptBackfillPolicy((current) => ({
                    ...current,
                    enabled: checked,
                  }))
                }}
              >
                Allow this user policy to be considered by future prompt backfill planning.
              </CheckRow>
              <div className="grid gap-2">
                <div className={ops.meta}>Canary switches</div>
                {[
                  {
                    key: 'prompt_1_canary_enabled' as const,
                    tenantKey: 'allow_prompt_1_canary' as const,
                    label: 'Prompt 1 metadata gate canary',
                  },
                  {
                    key: 'prompt_2_canary_enabled' as const,
                    tenantKey: 'allow_prompt_2_canary' as const,
                    label: 'Prompt 2 enrichment canary',
                  },
                  {
                    key: 'historical_runs_enabled' as const,
                    tenantKey: 'allow_historical_runs' as const,
                    label: 'Historical prompt runs',
                  },
                ].map((item) => (
                  <Card size="sm" key={item.key}>
                    <CheckRow
                      checked={promptBackfillTenantPolicy[item.tenantKey]}
                      onChange={(checked) => {
                        setPromptBackfillTenantSaved(false)
                        setPromptBackfillTenantPolicy((current) => ({
                          ...current,
                          [item.tenantKey]: checked,
                        }))
                      }}
                    >
                      Tenant allows {item.label.toLowerCase()}.
                    </CheckRow>
                    <div className="mt-2">
                      <CheckRow
                        checked={promptBackfillPolicy[item.key]}
                        onChange={(checked) => {
                          setPromptBackfillSaved(false)
                          setPromptBackfillPolicy((current) => ({
                            ...current,
                            [item.key]: checked,
                          }))
                        }}
                      >
                        This user enables {item.label.toLowerCase()}.
                      </CheckRow>
                    </div>
                  </Card>
                ))}
              </div>
              <div className="grid gap-2 md:grid-cols-2">
                <Field label="Tenant max jobs/day">
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={10000}
                    value={promptBackfillTenantPolicy.max_jobs_per_day}
                    onChange={(event) => {
                      setPromptBackfillTenantSaved(false)
                      setPromptBackfillTenantPolicy((current) => ({
                        ...current,
                        max_jobs_per_day: Number(event.target.value),
                      }))
                    }}
                  />
                </Field>
                <Field label="Tenant max cost/day">
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={100000}
                    value={promptBackfillTenantPolicy.max_cost_units_per_day}
                    onChange={(event) => {
                      setPromptBackfillTenantSaved(false)
                      setPromptBackfillTenantPolicy((current) => ({
                        ...current,
                        max_cost_units_per_day: Number(event.target.value),
                      }))
                    }}
                  />
                </Field>
              </div>
              <CheckRow
                checked={promptBackfillPolicy.dry_run_required}
                onChange={(checked) => {
                  setPromptBackfillSaved(false)
                  setPromptBackfillPolicy((current) => ({
                    ...current,
                    dry_run_required: checked,
                  }))
                }}
              >
                Require dry-run estimate before historical prompt jobs can be queued.
              </CheckRow>
              <CheckRow
                checked={promptBackfillPolicy.require_review_before_live}
                onChange={(checked) => {
                  setPromptBackfillSaved(false)
                  setPromptBackfillPolicy((current) => ({
                    ...current,
                    require_review_before_live: checked,
                  }))
                }}
              >
                Require human review before using prompt-derived data broadly.
              </CheckRow>
              <CheckRow
                checked={promptBackfillPolicy.skip_when_metadata_safe}
                onChange={(checked) => {
                  setPromptBackfillSaved(false)
                  setPromptBackfillPolicy((current) => ({
                    ...current,
                    skip_when_metadata_safe: checked,
                  }))
                }}
              >
                Skip prompt work when deterministic metadata is already safe enough.
              </CheckRow>
              <CheckRow
                checked={promptBackfillPolicy.include_raw_source_by_default}
                onChange={(checked) => {
                  setPromptBackfillSaved(false)
                  setPromptBackfillPolicy((current) => ({
                    ...current,
                    include_raw_source_by_default: checked,
                  }))
                }}
              >
                Include full raw source by default. Keep this off unless source policy explicitly
                allows it.
              </CheckRow>
              <Field label="Max prompt jobs per day">
                <Input
                  size="sm"
                  type="number"
                  min={1}
                  max={10000}
                  value={promptBackfillPolicy.max_jobs_per_day}
                  onChange={(event) => {
                    setPromptBackfillSaved(false)
                    setPromptBackfillPolicy((current) => ({
                      ...current,
                      max_jobs_per_day: Number(event.target.value),
                    }))
                  }}
                />
              </Field>
              <Field label="Max cost units per day">
                <Input
                  size="sm"
                  type="number"
                  min={1}
                  max={100000}
                  value={promptBackfillPolicy.max_cost_units_per_day}
                  onChange={(event) => {
                    setPromptBackfillSaved(false)
                    setPromptBackfillPolicy((current) => ({
                      ...current,
                      max_cost_units_per_day: Number(event.target.value),
                    }))
                  }}
                />
              </Field>
            </div>
          </Card>

          <Card size="sm">
            <div className="mb-3 flex items-center gap-2">
              <SaraIcon name="entity.database" size="md" decorative />
              <h3 className={ops.strong}>Read-only estimate</h3>
            </div>
            <JsonBlock
              label="Read-only estimate"
              value={{
                enabled_scope_count: promptBackfillEstimate.enabled_scope_count,
                estimated_total_candidates: promptBackfillEstimate.estimated_total_candidates,
                notes: promptBackfillEstimate.notes,
              }}
            />
          </Card>

          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void savePromptBackfillTenantPolicy()}
              disabled={promptBackfillTenantSaving}
              variant="secondary"
              size="sm"
              leadingIcon="navigation.approvals"
            >
              Save tenant guardrails
            </Button>
            <Button
              onClick={() => void savePromptBackfillPolicy()}
              disabled={promptBackfillSaving}
              size="sm"
              leadingIcon="action.save"
            >
              Save policy
            </Button>
            <Button
              onClick={resetPromptBackfillPolicy}
              disabled={promptBackfillSaving}
              variant="neutral"
              size="sm"
            >
              Reset defaults
            </Button>
            <Button
              onClick={resetPromptBackfillTenantPolicy}
              disabled={promptBackfillTenantSaving}
              variant="neutral"
              size="sm"
            >
              Reset guardrails
            </Button>
            <Button
              onClick={() => void runPromptBackfillDryRun()}
              disabled={promptBackfillDryRunLoading}
              variant="neutral"
              size="sm"
              leadingIcon="entity.database"
            >
              Dry-run preview
            </Button>
            {promptBackfillTenantSaved ? <ToneBadge tone="good">Guardrails saved</ToneBadge> : null}
            {promptBackfillSaved ? <ToneBadge tone="good">Policy saved</ToneBadge> : null}
          </div>
          {promptBackfillDryRun ? (
            <Card size="sm">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div>
                  <h3 className={ops.strong}>Dry-run preview</h3>
                  <p className={cn(ops.meta, op.above1)}>
                    Generated {formatDate(promptBackfillDryRun.generated_at)}. No prompt jobs were
                    queued.
                  </p>
                  <p className={cn(ops.meta, op.above1, 'break-all')}>
                    Plan {promptBackfillDryRun.plan_hash.slice(0, 16)}
                  </p>
                </div>
                <ToneBadge tone="good">Dry-run only</ToneBadge>
              </div>
              <div className={cn(ops.text, 'grid gap-2')}>
                {promptBackfillDryRun.groups.map((group) => (
                  <Card size="xs" key={group.object_type}>
                    <div className="flex items-center justify-between gap-2">
                      <span className={ops.strong}>
                        {PROMPT_BACKFILL_OBJECT_FAMILY_COPY[group.object_type]}
                      </span>
                      <ToneBadge tone={group.enabled ? 'info' : 'warn'}>
                        {group.enabled ? 'candidate' : 'blocked'}
                      </ToneBadge>
                    </div>
                    <div className={cn(ops.meta, op.above1)}>
                      {formatNumber(group.selected_count)} selected ·{' '}
                      {formatNumber(group.new_candidate_count)} new ·{' '}
                      {formatNumber(group.already_processed_count)} already handled ·{' '}
                      {formatNumber(group.blocked_count)} blocked ·{' '}
                      {formatNumber(group.candidates.length)} sampled
                      {group.blocked_reason ? ` · ${formatKeyLabel(group.blocked_reason)}` : ''}
                    </div>
                    {group.latest_run_at ? (
                      <div className={cn(ops.meta, op.above1)}>
                        Latest run {formatKeyLabel(group.latest_run_status)} ·{' '}
                        {formatDate(group.latest_run_at)}
                      </div>
                    ) : null}
                    {(group.reason_codes ?? []).length ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {(group.reason_codes ?? []).slice(0, 6).map((reasonCode) => (
                          <ToneBadge key={`${group.object_type}-${reasonCode}`}>
                            {formatKeyLabel(reasonCode)}
                          </ToneBadge>
                        ))}
                      </div>
                    ) : null}
                  </Card>
                ))}
              </div>
            </Card>
          ) : null}

          <Card size="sm">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className={ops.strong}>Start guarded canary</h3>
                <p className={cn(ops.meta, op.above1)}>
                  Runs only sampled dry-run objects. Re-runs skip matching object/source/prompt
                  ledger entries across users.
                </p>
              </div>
              <ToneBadge tone={promptCanaryEffectiveEnabled ? 'info' : 'warn'}>
                {promptCanaryEffectiveEnabled ? 'Canary allowed' : 'Locked'}
              </ToneBadge>
            </div>
            <div className="grid gap-3">
              <SelectField
                label="Prompt"
                value={promptCanaryRuntime}
                onValueChange={(value) => setPromptCanaryRuntime(value)}
                options={[
                  { value: LIGHT_GATE_RUNTIME, label: 'Prompt 1 metadata gate' },
                  { value: AGENTIC_RUNTIME, label: 'Prompt 2 enrichment review' },
                ]}
              />
              <SelectField
                label="Object group"
                value={promptCanaryObjectType}
                onValueChange={(value) => setPromptCanaryObjectType(value)}
                options={[
                  { value: '', label: 'All enabled dry-run groups' },
                  ...PROMPT_BACKFILL_OBJECT_FAMILY_KEYS.map((objectType) => ({
                    value: objectType,
                    label: PROMPT_BACKFILL_OBJECT_FAMILY_COPY[objectType],
                  })),
                ]}
              />
              <Field label="Sample limit">
                <Input
                  size="sm"
                  type="number"
                  min={1}
                  max={10}
                  value={promptCanarySampleLimit}
                  onChange={(event) =>
                    setPromptCanarySampleLimit(
                      Math.min(Math.max(Number(event.target.value) || 1, 1), 10)
                    )
                  }
                />
              </Field>
              <Field label="Approval phrase">
                <Input
                  size="sm"
                  value={promptCanaryApproval}
                  onChange={(event) => setPromptCanaryApproval(event.target.value)}
                  placeholder="START_PROMPT_CANARY"
                />
              </Field>
              <div className={cn(ops.meta, 'grid gap-2')}>
                <div>
                  Active revision:{' '}
                  {activeCanaryRevision
                    ? `v${activeCanaryRevision.version} ${activeCanaryRevision.prompt_hash.slice(
                        0,
                        10
                      )}`
                    : 'missing'}
                </div>
                <div>
                  Dry-run selection:{' '}
                  {promptBackfillDryRun
                    ? `${formatNumber(promptCanaryCandidateCount)} new candidates`
                    : 'run preview first'}
                </div>
              </div>
              <Button
                onClick={() => void startPromptCanary()}
                disabled={
                  promptCanaryStarting ||
                  !promptBackfillDryRun ||
                  !promptCanaryEffectiveEnabled ||
                  !activeCanaryRevision ||
                  promptCanaryApproval !== 'START_PROMPT_CANARY' ||
                  promptCanaryCandidateCount < 1
                }
                size="sm"
                leadingIcon="action.run"
              >
                Start {promptCanaryRuntime === LIGHT_GATE_RUNTIME ? 'Prompt 1' : 'Prompt 2'} canary
              </Button>
              {promptCanaryLastResult ? (
                <Alert tone="success" density="compact">
                  Run {promptCanaryLastResult.status}:{' '}
                  {formatNumber(promptCanaryLastResult.completed_count)} completed,{' '}
                  {formatNumber(promptCanaryLastResult.failed_count)} failed,{' '}
                  {formatNumber(promptCanaryLastResult.already_processed_count)} already handled.
                </Alert>
              ) : null}
            </div>
          </Card>

          <Card size="sm">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h3 className={ops.strong}>Prompt run history</h3>
              <Button
                onClick={() => void loadPromptRuns()}
                variant="neutral"
                size="sm"
                leadingIcon="action.refresh"
              >
                Refresh
              </Button>
            </div>
            <div className="space-y-2">
              {promptRuns.length ? (
                promptRuns.slice(0, 8).map((run) => (
                  <Card size="xs" key={run.id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <ToneBadge
                        tone={
                          run.status === 'completed'
                            ? 'good'
                            : run.status === 'failed'
                              ? 'bad'
                              : 'warn'
                        }
                      >
                        {formatKeyLabel(run.status)}
                      </ToneBadge>
                      <span className={ops.strong}>{runtimeName(run.runtime_key)}</span>
                      <span className={ops.meta}>
                        {run.object_type
                          ? (PROMPT_BACKFILL_OBJECT_FAMILY_COPY[
                              run.object_type as PromptBackfillObjectFamilyKey
                            ] ?? formatKeyLabel(run.object_type))
                          : 'all enabled groups'}
                      </span>
                    </div>
                    <div className={cn(ops.meta, op.above1)}>
                      {formatNumber(run.selected_count)} selected ·{' '}
                      {formatNumber(run.completed_count)} completed ·{' '}
                      {formatNumber(run.failed_count)} failed ·{' '}
                      {formatNumber(run.already_processed_count)} already handled ·{' '}
                      {formatNumber(run.review_candidate_count)} review candidates
                    </div>
                    <div className={cn(ops.meta, op.above1)}>
                      {formatDate(run.created_at)}
                      {run.dry_run_plan_hash ? ` · plan ${run.dry_run_plan_hash.slice(0, 10)}` : ''}
                    </div>
                  </Card>
                ))
              ) : (
                <StateNotice kind="empty" message="No prompt canary runs yet." />
              )}
            </div>
            {promptRunLedger.length ? (
              <div className={cn(ops.meta, op.above3)}>
                {formatNumber(promptRunLedger.length)} recent ledger entries loaded for duplicate
                and rerun checks.
              </div>
            ) : null}
          </Card>
        </div>
      </div>
    </PanelCard>
  )

  const renderObjectCoverage = () => (
    <PanelCard size="lg" title="Object Coverage" icon="entity.files" id="object-coverage">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Metric
          label="Readable or partial"
          value={formatNumber(summary.completed_refs + summary.partial_refs)}
        />
        <Metric label="Pending refs" value={formatNumber(summary.pending_refs)} tone="warn" />
        <Metric
          label="Stale metadata"
          value={formatNumber(summary.stale_metadata + summary.stale_refs)}
          tone="warn"
        />
        <Metric
          label="Missing tools"
          value={formatNumber(toolMapping?.missing_tool_count ?? 0)}
          help={HELP_TEXT.missingTool}
          tone={(toolMapping?.missing_tool_count ?? 0) > 0 ? 'bad' : 'good'}
        />
      </div>

      <div className={op.tableFrame}>
        <Table density="dense">
          <TableHeader>
            <TableRow>
              <TableHead className="whitespace-nowrap">Object type</TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Prepared
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Registered
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Pending
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Skipped
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Failed
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Stale
              </TableHead>
              <TableHead numeric className="whitespace-nowrap">
                Last job
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody
            emptyColumnCount={8}
            emptyState={{
              state: 'empty',
              title: 'No object types registered yet.',
              description: null,
            }}
          >
            {typeCoverage.map((row) => (
              <TableRow key={row.object_type}>
                <TableCell className="whitespace-nowrap">
                  <span className={ops.strong}>{row.object_type}</span>
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.current_metadata_count)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.registered_count)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.pending_jobs)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.skipped_jobs)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.failed_jobs)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatNumber(row.stale_count)}
                </TableCell>
                <TableCell numeric className="whitespace-nowrap">
                  {formatDate(row.last_job_at)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className={op.sectionBreak}>
        <div className={cn(op.filterRow, 'mb-4')}>
          <SearchField
            value={objectSearch}
            onChange={setObjectSearch}
            placeholder="Search name, source, ref, or ID"
            clearLabel="Clear search"
          />
          <SelectField
            label="Object type"
            value={objectTypeFilter}
            onValueChange={(value) => setObjectTypeFilter(value)}
            options={[
              { value: '', label: 'All object types' },
              ...objectTypeOptions.map((objectType) => ({ value: objectType, label: objectType })),
            ]}
          />
          <SelectField
            label="Metadata state"
            value={metadataStatusFilter}
            onValueChange={(value) => setMetadataStatusFilter(value)}
            options={[
              ...METADATA_STATUS_OPTIONS.map((status) => ({
                value: status,
                label: status || 'All metadata states',
              })),
            ]}
          />
          <Button
            onClick={() => void loadObjects()}
            disabled={objectsLoading}
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            loading={objectsLoading}
          >
            Apply
          </Button>
        </div>

        <div className="space-y-3 md:hidden">
          {!objects.length && !objectsLoading ? (
            <StateNotice
              kind="filteredEmpty"
              message="No prepared objects match the current filters."
            />
          ) : null}
          {objects.map((object) => {
            const status = objectStatusExplanation(object, runtimeSummary)
            const metadataSafety = metadataSafetyCopy(object.safe_to_answer_from_metadata)
            const detailRequirement = detailRequirementCopy(object.detail_required)
            const rawSourceRequirement = rawSourceRequirementCopy(object.raw_source_required)
            return (
              <Card size="sm" key={object.object_ref_id}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className={ops.meta}>
                      <LabelWithHelp
                        label={objectIdentityLabel(object.object_type, object.source_kind)}
                        help={objectIdentityHelp(object.object_type, object.source_kind)}
                      />
                    </div>
                    <div className={cn(ops.strong, op.above1)}>
                      {object.title ?? object.object_id}
                    </div>
                  </div>
                  <Button
                    onClick={() => void openObject(object.object_ref_id)}
                    variant="neutral"
                    size="sm"
                    className="shrink-0"
                    iconOnly
                    icon="action.show"
                    aria-label="Open object inspector"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <ToneBadge tone={status.tone} help={{ title: status.label, body: status.detail }}>
                    {status.label}
                  </ToneBadge>
                  <ToneBadge
                    help={{
                      title: `Metadata ${formatKeyLabel(object.metadata_status).toLowerCase()}`,
                      body: HELP_TEXT.metadataStatus,
                    }}
                  >{`Metadata ${formatKeyLabel(object.metadata_status).toLowerCase()}`}</ToneBadge>
                </div>
                <div className="mt-3 grid gap-2">
                  <div className={ops.text}>
                    <LabelWithHelp label={metadataSafety.label} help={metadataSafety.detail} />
                  </div>
                  <div className={ops.text}>
                    <LabelWithHelp
                      label={detailRequirement.label}
                      help={detailRequirement.detail}
                    />
                  </div>
                  <div className={ops.text}>
                    <LabelWithHelp
                      label={rawSourceRequirement.label}
                      help={rawSourceRequirement.detail}
                    />
                  </div>
                </div>
                <div className={cn(ops.meta, op.above3)}>
                  Ref {compactId(object.object_ref_id)} · Source ID {compactId(object.object_id)}
                </div>
              </Card>
            )
          })}
        </div>

        <div className={cn(op.tableFrame, 'hidden md:block')}>
          <Table density="compact">
            <TableHeader>
              <TableRow>
                <TableHead className="whitespace-nowrap">Name or title</TableHead>
                <TableHead className="whitespace-nowrap">
                  <LabelWithHelp label="Type/source" help={HELP_TEXT.objectIdentity} />
                </TableHead>
                <TableHead className="whitespace-nowrap">
                  <LabelWithHelp label="Current verdict" help={HELP_TEXT.primaryVerdict} />
                </TableHead>
                <TableHead className="whitespace-nowrap">
                  <LabelWithHelp label="Metadata summary" help={HELP_TEXT.safeFromMetadata} />
                </TableHead>
                <TableHead className="whitespace-nowrap">
                  <LabelWithHelp label="Detail read" help={HELP_TEXT.detailRequired} />
                </TableHead>
                <TableHead className="whitespace-nowrap">
                  <LabelWithHelp label="Raw source" help={HELP_TEXT.rawSourceRequired} />
                </TableHead>
                <TableHead className="whitespace-nowrap">Refs</TableHead>
                <TableHead className="whitespace-nowrap">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={8}
              emptyState={{
                state: 'empty',
                title: 'No prepared objects match the current filters.',
                description: null,
              }}
            >
              {objects.map((object) => {
                const status = objectStatusExplanation(object, runtimeSummary)
                const metadataSafety = metadataSafetyCopy(object.safe_to_answer_from_metadata)
                const detailRequirement = detailRequirementCopy(object.detail_required)
                const rawSourceRequirement = rawSourceRequirementCopy(object.raw_source_required)
                return (
                  <TableRow key={object.object_ref_id}>
                    <TableCell className="min-w-64">
                      <div className={ops.strong}>{object.title ?? 'Untitled object'}</div>
                      <div className={cn(ops.meta, op.above1)}>
                        <LabelWithHelp
                          label={`Metadata: ${formatKeyLabel(object.metadata_status)}`}
                          help={HELP_TEXT.metadataStatus}
                        />
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <div className={ops.strong}>{objectTypeLabel(object.object_type)}</div>
                      <div className={ops.meta}>{sourceKindLabel(object.source_kind)}</div>
                      <div className={cn(ops.meta, ops.mono, op.above1)}>
                        {object.object_type} / {object.source_kind}
                      </div>
                    </TableCell>
                    <TableCell className="min-w-72">
                      <ToneBadge
                        tone={status.tone}
                        help={{ title: status.label, body: status.detail }}
                      >
                        {status.label}
                      </ToneBadge>
                    </TableCell>
                    <TableCell className="min-w-56">
                      <ToneBadge
                        tone={metadataSafety.tone}
                        help={{ title: metadataSafety.label, body: metadataSafety.detail }}
                      >
                        {metadataSafety.label}
                      </ToneBadge>
                    </TableCell>
                    <TableCell className="min-w-56">
                      <ToneBadge
                        tone={detailRequirement.tone}
                        help={{ title: detailRequirement.label, body: detailRequirement.detail }}
                      >
                        {detailRequirement.label}
                      </ToneBadge>
                    </TableCell>
                    <TableCell className="min-w-56">
                      <ToneBadge
                        tone={rawSourceRequirement.tone}
                        help={{
                          title: rawSourceRequirement.label,
                          body: rawSourceRequirement.detail,
                        }}
                      >
                        {rawSourceRequirement.label}
                      </ToneBadge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <span className={cn(ops.meta, ops.mono)}>
                        ref {compactId(object.object_ref_id)}
                        <br />
                        id {compactId(object.object_id)}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Button
                        className="min-w-max"
                        onClick={() => void openObject(object.object_ref_id)}
                        variant="neutral"
                        size="sm"
                        leadingIcon="action.show"
                      >
                        Inspect
                      </Button>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      </div>
    </PanelCard>
  )

  const renderIssues = () => (
    <PanelCard size="lg" title="Issues To Review" icon="status.warning" id="issues-to-review">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Metric label="Failed jobs" value={formatNumber(summary.failed_jobs)} tone="bad" />
        <Metric
          label="Unexpected skipped"
          value={formatNumber(runtimeSummary.unexpected_issue_counts.unexpected_skipped_jobs)}
          help={HELP_TEXT.skipped}
          tone={runtimeSummary.unexpected_issue_counts.unexpected_skipped_jobs ? 'bad' : 'good'}
        />
        <Metric
          label="Stale metadata"
          value={formatNumber(runtimeSummary.unexpected_issue_counts.stale_metadata)}
          tone={runtimeSummary.unexpected_issue_counts.stale_metadata ? 'warn' : 'good'}
        />
        <Metric
          label="Missing tools"
          value={formatNumber(runtimeSummary.unexpected_issue_counts.missing_tool_mappings)}
          help={HELP_TEXT.missingTool}
          tone={runtimeSummary.unexpected_issue_counts.missing_tool_mappings ? 'bad' : 'good'}
        />
      </div>

      <div className={op.columns}>
        <Card size="sm">
          <h3 className={ops.strong}>Review groups</h3>
          <div className="mt-3 space-y-2">
            {issueGroups.length ? (
              <ul className={ops.rows}>
                {issueGroups.map((group) => (
                  <li
                    key={`${group.status}:${group.skip_reason}:${group.recipe_key}:${group.object_type}`}
                  >
                    <div className={op.datedHead}>
                      <span className={ops.row}>
                        <ToneBadge tone={group.status === 'failed' ? 'bad' : 'warn'}>
                          {group.status}
                        </ToneBadge>
                        <span className={ops.strong}>
                          {formatNumber(group.count)} {group.object_type}
                        </span>
                      </span>
                      <span className={ops.meta}>
                        Last updated {formatDate(group.latest_updated_at)}
                      </span>
                    </div>
                    <p className={cn(ops.text, op.above1)}>
                      {group.recipe_key ?? 'No recipe'} ·{' '}
                      {preparedSkipReason(group.skip_reason, group.status)}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <Alert tone="success" density="compact">
                No failed jobs, unexpected skipped groups, or pending groups are currently shown.
              </Alert>
            )}
          </div>
        </Card>

        <Card size="sm">
          <h3 className={ops.strong}>Expected skipped jobs</h3>
          <div className="mt-3 space-y-2">
            {expectedSkippedGroups.length ? (
              expectedSkippedGroups.map((group) => (
                <Card size="sm" key={group.reason}>
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneBadge tone="info">{formatNumber(group.count)} skipped</ToneBadge>
                    <span className={cn(ops.meta, ops.mono)}>{group.reason}</span>
                  </div>
                  <div className={cn(ops.text, op.above2)}>{group.explanation}</div>
                </Card>
              ))
            ) : (
              <StateNotice
                kind="empty"
                message="No expected skipped Prompt 1 or Prompt 2 groups are currently stored."
              />
            )}
          </div>
        </Card>
      </div>

      <div>
        <Disclosure title="Debug job rows">
          <div className={op.tableFrame}>
            <Table density="dense">
              <TableHeader>
                <TableRow>
                  <TableHead className="whitespace-nowrap">Status</TableHead>
                  <TableHead className="whitespace-nowrap">Object</TableHead>
                  <TableHead className="whitespace-nowrap">Recipe</TableHead>
                  <TableHead className="whitespace-nowrap">Attempt</TableHead>
                  <TableHead className="whitespace-nowrap">Grund</TableHead>
                  <TableHead className="whitespace-nowrap">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                emptyColumnCount={6}
                emptyState={{ state: 'empty', title: 'No job rows recorded.', description: null }}
              >
                {jobs.map((job) => (
                  <TableRow key={job.id}>
                    <TableCell className="whitespace-nowrap">{job.status}</TableCell>
                    <TableCell className="whitespace-nowrap">{job.object_type}</TableCell>
                    <TableCell className="whitespace-nowrap">{job.recipe_key ?? '-'}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {job.attempt}/{job.max_attempts}
                    </TableCell>
                    <TableCell className="min-w-52">
                      {preparedSkipReason(job.skip_reason, job.status)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {formatDate(job.updated_at)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Disclosure>
      </div>
    </PanelCard>
  )

  const renderPromptLab = () => (
    <PanelCard size="lg" title="Prompt Lab" icon="action.display" id="prompt-lab">
      <div className={op.columnsSide}>
        <div className="space-y-3">
          {promptRevisions.map((revision) => {
            const active = activeForRuntime(revision.runtime_key)
            const evalSummary = revisionEvalSummary(revision)
            const liveEnabled = liveForRuntime(revision.runtime_key)
            return (
              <Card size="sm" key={revision.id}>
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <ToneBadge
                        tone={revision.runtime_key === LIGHT_GATE_RUNTIME ? 'info' : 'warn'}
                        icon={false}
                      >
                        {runtimeName(revision.runtime_key)}
                      </ToneBadge>
                      <ToneBadge tone={revision.status === 'active' ? 'good' : 'default'}>
                        {revision.status}
                      </ToneBadge>
                      <ToneBadge>v{revision.version}</ToneBadge>
                      <ToneBadge
                        tone={liveEnabled ? 'good' : 'warn'}
                        help={{
                          title: liveEnabled ? 'Runtime execution live' : 'Runtime execution off',
                          body: HELP_TEXT.liveRuntime,
                        }}
                      >
                        {liveEnabled ? 'Runtime execution live' : 'Runtime execution off'}
                      </ToneBadge>
                    </div>
                    <h3 className={cn(ops.strong, op.above2)}>{revision.prompt_key}</h3>
                    <div className={cn(ops.text, op.above1)}>
                      This revision affects {runtimeName(revision.runtime_key)} only. Current active
                      revision: {active ? `v${active.version}` : 'none'}.
                    </div>
                    <div className={cn(ops.meta, op.above2, 'flex flex-wrap gap-2')}>
                      <span>
                        <LabelWithHelp
                          label={`${evalSummary.passed}/${evalSummary.failed} eval pass/fail`}
                          help={HELP_TEXT.evalResult}
                        />
                      </span>
                      <span>
                        <LabelWithHelp
                          label={`${revision.output_schema_version} · ${revision.tool_scope_key}`}
                          help={HELP_TEXT.promptDebug}
                        />
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Button onClick={() => editAsDraft(revision)} variant="neutral" size="sm">
                      Edit
                    </Button>
                    {revision.status === 'draft' ? (
                      <Button
                        onClick={() => setActivationCandidate(revision)}
                        disabled={promptActionLoading}
                        variant="neutral"
                        size="sm"
                        leadingIcon="status.success"
                      >
                        Review activation
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="mt-3">
                  <Disclosure title="Debug prompt details">
                    <div className="mt-3 grid gap-3 xl:grid-cols-2">
                      <JsonBlock
                        label="Revision details"
                        value={{
                          id: revision.id,
                          runtime_key: revision.runtime_key,
                          prompt_hash: revision.prompt_hash,
                          output_schema_version: revision.output_schema_version,
                          tool_scope_key: revision.tool_scope_key,
                          model_profile: revision.model_profile,
                          notes: revision.notes,
                        }}
                      />
                      <JsonBlock
                        label="Prompt templates"
                        value={{
                          system_prompt_template: revision.system_prompt_template,
                          user_prompt_template: revision.user_prompt_template,
                        }}
                      />
                    </div>
                  </Disclosure>
                </div>
              </Card>
            )
          })}
        </div>

        <Card size="sm">
          <h3 className={ops.strong}>Draft editor</h3>
          <div className="mt-3 space-y-3">
            <SelectField
              label="Prompt runtime"
              value={draftRuntime}
              onValueChange={(value) => setDraftRuntime(value)}
              options={[
                { value: LIGHT_GATE_RUNTIME, label: 'Prompt 1 metadata gate' },
                { value: AGENTIC_RUNTIME, label: 'Prompt 2 full enrichment' },
              ]}
            />
            <Textarea
              size="sm"
              rows={7}
              typography="code"
              value={draftSystemPrompt}
              onChange={(event) => setDraftSystemPrompt(event.target.value)}
              placeholder="System prompt template"
              aria-label="System prompt template"
            />
            <Textarea
              size="sm"
              rows={7}
              typography="code"
              value={draftUserPrompt}
              onChange={(event) => setDraftUserPrompt(event.target.value)}
              placeholder="User prompt template"
              aria-label="User prompt template"
            />
            <Input
              size="sm"
              value={draftNotes}
              onChange={(event) => setDraftNotes(event.target.value)}
              placeholder="Notes"
              aria-label="Notes"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => void validateDraft()}
                disabled={promptActionLoading}
                variant="neutral"
                size="sm"
              >
                Validate
              </Button>
              <Button onClick={() => void createDraft()} disabled={promptActionLoading} size="sm">
                Create draft
              </Button>
            </div>
            {draftValidation ? (
              <JsonBlock label="Draft validation" value={draftValidation} />
            ) : null}
          </div>
        </Card>
      </div>

      <Card size="sm">
        <h3 className={ops.strong}>Test cases</h3>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          <SelectField
            label="Prompt revision"
            value={evalRevisionId}
            onValueChange={(value) => setEvalRevisionId(value)}
            options={[
              ...evalRevisionOptions.map((revision) => ({
                value: revision.id,
                label: `${runtimeName(revision.runtime_key)} v${revision.version} (${revision.status})`,
              })),
            ]}
          />
          <SelectField
            label="Test case"
            value={evalFixtureId}
            onValueChange={(value) => setEvalFixtureId(value)}
            options={[
              ...evalFixtureOptions.map((fixture) => ({
                value: fixture.id,
                label: recipePurpose(fixture.recipe_key, fixture.name),
              })),
            ]}
          />
        </div>
        <div className={cn(op.runRow, 'mt-3')}>
          <Input
            size="sm"
            value={realEvalApproval}
            onChange={(event) => setRealEvalApproval(event.target.value)}
            placeholder="Type RUN_REAL_FIXTURE_EVAL to enable real fixture eval"
            aria-label="Type RUN_REAL_FIXTURE_EVAL to enable real fixture eval"
          />
          <Button
            onClick={() => void runEval('dry_fixture')}
            disabled={promptActionLoading || !evalRevisionId || !evalFixtureId}
            variant="neutral"
            size="sm"
            className="whitespace-nowrap"
            leadingIcon="action.run"
          >
            Run dry eval
          </Button>
          <Button
            onClick={() => void runEval('real_fixture_llm')}
            disabled={
              promptActionLoading ||
              !evalRevisionId ||
              !evalFixtureId ||
              realEvalApproval !== 'RUN_REAL_FIXTURE_EVAL'
            }
            size="sm"
            className="whitespace-nowrap"
            leadingIcon="action.run"
          >
            Run real fixture eval
          </Button>
        </div>
        <div className={cn(op.runRow, 'mt-3')}>
          <Input
            size="sm"
            value={evalSuiteApproval}
            onChange={(event) => setEvalSuiteApproval(event.target.value)}
            placeholder="Type RUN_REAL_FIXTURE_EVAL for a real Prompt 1 fixture suite"
            aria-label="Type RUN_REAL_FIXTURE_EVAL for a real Prompt 1 fixture suite"
          />
          <Button
            onClick={() => void runEvalSuite('dry_fixture')}
            disabled={evalSuiteRunning || !evalRevisionId}
            variant="neutral"
            size="sm"
            className="whitespace-nowrap"
            leadingIcon="action.run"
          >
            Run dry suite
          </Button>
          <Button
            onClick={() => void runEvalSuite('real_fixture_llm')}
            disabled={
              evalSuiteRunning ||
              !evalRevisionId ||
              selectedEvalRevision?.runtime_key !== LIGHT_GATE_RUNTIME ||
              evalSuiteApproval !== 'RUN_REAL_FIXTURE_EVAL'
            }
            size="sm"
            className="whitespace-nowrap"
            leadingIcon="action.run"
          >
            Run real suite
          </Button>
        </div>

        <div className="mt-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className={ops.strong}>
              <LabelWithHelp label="Grouped test cases" help={HELP_TEXT.testCase} />
            </div>
            <SelectField
              label="Prompt"
              value={testCaseRuntimeFilter}
              onValueChange={(value) => setTestCaseRuntimeFilter(value)}
              options={[
                { value: LIGHT_GATE_RUNTIME, label: 'Prompt 1' },
                { value: AGENTIC_RUNTIME, label: 'Prompt 2' },
              ]}
            />
          </div>
          <Accordion
            type="single"
            collapsible
            variant="card"
            value={expandedTestCaseKey ?? ''}
            onValueChange={(next) => setExpandedTestCaseKey(next || null)}
          >
            {testCaseGroups.map((group) => {
              const canonical = group.fixtures[0]
              const relatedRuns = promptEvalRuns.filter((run) =>
                group.fixtures.some((fixture) => fixture.id === run.fixture_id)
              )
              const latestRun = relatedRuns[0]
              return (
                <AccordionItem key={group.key} value={group.key}>
                  <AccordionTrigger
                    description={<span className={op.machineKey}>{group.recipe_key}</span>}
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className={ops.strong}>{group.purpose}</span>
                      <ToneBadge>{canonical.object_type}</ToneBadge>
                      {group.fixtures.length > 1 ? (
                        <ToneBadge tone="warn">{group.fixtures.length} stored duplicates</ToneBadge>
                      ) : null}
                      {latestRun ? (
                        <ToneBadge tone={latestRun.passed ? 'good' : 'bad'}>
                          Latest eval {latestRun.passed ? 'passed' : 'failed'}
                        </ToneBadge>
                      ) : null}
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="grid gap-3 xl:grid-cols-2">
                      <JsonBlock
                        label="Test case input"
                        value={{
                          recipe_key: group.recipe_key,
                          fixture_ids: group.fixtures.map((fixture) => fixture.id),
                          input_snapshot: canonical.input_snapshot,
                        }}
                      />
                      <JsonBlock
                        label="Expected assertions and latest result"
                        value={{
                          expected_assertions: canonical.expected_assertions,
                          latest_eval_result: latestRun
                            ? {
                                id: latestRun.id,
                                mode: latestRun.eval_mode,
                                passed: latestRun.passed,
                                result_json: latestRun.result_json,
                                assertions: latestRun.assertion_results,
                              }
                            : null,
                        }}
                      />
                    </div>
                  </AccordionContent>
                </AccordionItem>
              )
            })}
          </Accordion>
        </div>
      </Card>
    </PanelCard>
  )

  const renderObjectInspector = () => {
    const objectRef = asRecord(inspector?.object_ref)
    const metadata = asRecord(inspector?.metadata)
    const projection = asRecord(inspector?.projection)
    const answerability = asRecord(inspector?.answerability)
    const sourcePolicy = asRecord(inspector?.source_policy)
    const title =
      stringValue(projection.title, '') ||
      stringValue(projection.display_title, '') ||
      stringValue(metadata.title, '') ||
      selectedObject?.title ||
      stringValue(objectRef.object_id, 'No object selected')
    const status = selectedObject
      ? objectStatusExplanation(selectedObject, runtimeSummary)
      : objectStatusExplanation(
          {
            safe_to_answer_from_metadata: answerability.safe_to_answer_from_metadata === true,
            detail_required: answerability.detail_required === true,
            raw_source_required: answerability.raw_source_required === true,
            missing_tool: Array.isArray(inspector?.missing_tool_mappings)
              ? inspector.missing_tool_mappings.length > 0
              : false,
          },
          runtimeSummary
        )
    const objectTypeRaw = stringValue(objectRef.object_type, selectedObject?.object_type ?? '')
    const sourceKindRaw = stringValue(objectRef.source_kind, selectedObject?.source_kind ?? '')
    const metadataSafety = metadataSafetyCopy(answerability.safe_to_answer_from_metadata === true)
    const detailRequirement = detailRequirementCopy(answerability.detail_required === true)
    const rawSourceRequirement = rawSourceRequirementCopy(
      answerability.raw_source_required === true
    )
    const assetDocumentText = asRecord(inspector?.asset_document_text)
    const extractedText =
      typeof assetDocumentText.text_plain === 'string' ? assetDocumentText.text_plain.trim() : ''
    const extractionAttempts = Array.isArray(assetDocumentText.extraction_attempts)
      ? assetDocumentText.extraction_attempts
      : []
    const rawTextStatus = objectLayerRawTextStatus({
      objectType: objectTypeRaw,
      assetDocumentText,
      extractionAttempts,
      extractedText,
      rawSourceRequired: answerability.raw_source_required === true,
    })
    const contextFields = Array.isArray(objectContextPack?.fields) ? objectContextPack.fields : []
    const verifiedSnippets = Array.isArray(objectContextPack?.verified_snippets)
      ? objectContextPack.verified_snippets
      : []
    const sourceMap = asRecord(objectContextPack?.source_map)
    const sourceMapSources = Array.isArray(sourceMap.sources) ? sourceMap.sources : []
    const sourceMapSegments = Array.isArray(sourceMap.segments) ? sourceMap.segments : []
    const graphEdges = Array.isArray(relationshipGraph?.edges) ? relationshipGraph.edges : []
    const graphCandidates = Array.isArray(relationshipGraph?.candidates)
      ? relationshipGraph.candidates
      : []
    const graphEdgeRecords = graphEdges.map(asRecord)
    const graphCandidateRecords = graphCandidates.map(asRecord)

    return (
      <PanelCard size="lg" title="Object Inspector" icon="entity.codeFile" id="object-inspector">
        {inspector ? (
          <div className="space-y-4">
            <Card size="md">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0">
                  <div className={ops.meta}>
                    <LabelWithHelp
                      label={objectIdentityLabel(objectTypeRaw, sourceKindRaw)}
                      help={objectIdentityHelp(objectTypeRaw, sourceKindRaw)}
                    />
                  </div>
                  <h3 className={cn(ops.strong, op.above1)}>{title}</h3>
                  <div className="mt-3 grid gap-2 lg:grid-cols-2">
                    <Card size="sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={ops.meta}>Current verdict</span>
                        <ToneBadge
                          tone={status.tone}
                          help={{ title: status.label, body: status.detail }}
                        >
                          {status.label}
                        </ToneBadge>
                      </div>
                    </Card>
                    <Card size="sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={ops.meta}>
                          <LabelWithHelp
                            label="Object-layer raw text"
                            help={HELP_TEXT.objectLayerRawText}
                          />
                        </span>
                        <ToneBadge
                          tone={rawTextStatus.tone}
                          help={{ title: rawTextStatus.label, body: rawTextStatus.detail }}
                        >
                          {rawTextStatus.label}
                        </ToneBadge>
                        {objectTypeRaw === 'asset' ? (
                          <ToneBadge tone={rawTextStatus.charCount > 0 ? 'good' : 'warn'}>
                            {formatNumber(rawTextStatus.charCount)} chars
                          </ToneBadge>
                        ) : null}
                      </div>
                      <p className={cn(ops.meta, op.above2)}>{rawTextStatus.summary}</p>
                      {rawTextStatus.latestReason ? (
                        <p className={cn(ops.meta, op.above1)}>{rawTextStatus.latestReason}</p>
                      ) : null}
                    </Card>
                  </div>
                  <div className="mt-3 grid gap-2 md:grid-cols-3">
                    <div className={ops.text}>
                      <LabelWithHelp label={metadataSafety.label} help={metadataSafety.detail} />
                    </div>
                    <div className={ops.text}>
                      <LabelWithHelp
                        label={detailRequirement.label}
                        help={detailRequirement.detail}
                      />
                    </div>
                    <div className={ops.text}>
                      <LabelWithHelp
                        label={rawSourceRequirement.label}
                        help={rawSourceRequirement.detail}
                      />
                    </div>
                  </div>
                </div>
                <div className={ops.meta}>Ref {compactId(selectedObjectRefId)}</div>
              </div>
            </Card>

            <div className="grid gap-3 lg:grid-cols-2">
              <Card size="sm">
                <div className={ops.strong}>
                  <LabelWithHelp label="What SARA can use now" help={HELP_TEXT.saraUsableNow} />
                </div>
                <p className={cn(ops.text, op.above1)}>
                  Metadata-layer summary and next-step guidance. This is not the raw asset text; raw
                  source evidence appears separately below when available.
                </p>
                <div className="mt-3">
                  <JsonBlock
                    label="What SARA can use now"
                    value={{
                      digest: projection.digest_text ?? metadata.digest_text ?? null,
                      status: status.label,
                      blocking_unknowns: answerability.blocking_unknowns ?? [],
                      recommended_next_tool_calls: inspector.recommended_next_tool_calls ?? [],
                      source_policy: sourcePolicy,
                    }}
                  />
                </div>
              </Card>
              <Card size="sm">
                <div className={ops.strong}>
                  <LabelWithHelp label="Debug details" help={HELP_TEXT.inspectorDebugDetails} />
                </div>
                <div className="mt-3 space-y-2">
                  <Disclosure
                    title="Object ref and metadata JSON"
                    help={HELP_TEXT.objectRefMetadata}
                  >
                    <JsonBlock
                      label="Object ref and metadata JSON"
                      value={{
                        object_ref: objectRef,
                        metadata,
                        answerability,
                        source_policy: sourcePolicy,
                      }}
                    />
                  </Disclosure>
                  <Disclosure
                    title="Projection and tool mapping JSON"
                    help={HELP_TEXT.projectionToolMapping}
                  >
                    <JsonBlock
                      label="Projection and tool mapping JSON"
                      value={{
                        projection,
                        missing_tool_mappings: inspector.missing_tool_mappings,
                        recommended_next_tool_calls: inspector.recommended_next_tool_calls,
                      }}
                    />
                  </Disclosure>
                  <Disclosure
                    title="Questions, items, evidence, and candidates"
                    help={HELP_TEXT.questionsEvidenceCandidates}
                  >
                    <JsonBlock
                      label="Questions, items, evidence, and candidates"
                      value={{
                        questions: inspector.questions,
                        items: inspector.items,
                        evidence_refs: inspector.evidence_refs,
                        relation_candidates: inspector.relation_candidates,
                        memory_candidates: inspector.memory_candidates,
                      }}
                    />
                  </Disclosure>
                  <Disclosure title="Raw context bundle" help={HELP_TEXT.rawContextBundle}>
                    <JsonBlock label="Raw context bundle" value={contextBundle} />
                  </Disclosure>
                </div>
              </Card>
            </div>

            {objectContextPack ? (
              <div className="grid gap-3 lg:grid-cols-2">
                <Card size="sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={ops.strong}>Object intelligence fields</span>
                    <ToneBadge tone={contextFields.length ? 'good' : 'warn'}>
                      {formatNumber(contextFields.length)} fields
                    </ToneBadge>
                    <ToneBadge tone={verifiedSnippets.length ? 'good' : 'info'}>
                      {formatNumber(verifiedSnippets.length)} snippets
                    </ToneBadge>
                  </div>
                  <div className="mt-3">
                    <JsonBlock
                      label="Object intelligence fields"
                      value={{
                        recipe_key: objectContextPack.recipe_key,
                        fields: contextFields,
                        verified_snippets: verifiedSnippets,
                        source_policy: objectContextPack.source_policy,
                      }}
                    />
                  </div>
                </Card>
                <Card size="sm">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={ops.strong}>Relationship graph and source map</span>
                        <ToneBadge tone={graphEdges.length ? 'good' : 'info'}>
                          {formatNumber(graphEdges.length)} edges
                        </ToneBadge>
                        <ToneBadge tone={graphCandidates.length ? 'warn' : 'info'}>
                          {formatNumber(graphCandidates.length)} candidates
                        </ToneBadge>
                      </div>
                      <p className={cn(ops.meta, op.above1)}>
                        Candidate decisions are managed in the Human Review Center. This summary and
                        its diagnostics are read-only.
                      </p>
                    </div>
                    <Button
                      asChild
                      variant="neutral"
                      size="sm"
                      className="shrink-0"
                      trailingIcon="navigation.forward"
                    >
                      <Link
                        href="/governance/review#review-atomic-units"
                        aria-label="Review relation candidates in the Human Review Center"
                      >
                        Review relation candidates
                      </Link>
                    </Button>
                  </div>
                  {graphEdgeRecords.length ? (
                    <div className="mt-3 space-y-2">
                      {graphEdgeRecords.slice(0, 6).map((edge, index) => (
                        <Card size="xs" key={stringValue(edge.id, `edge-${index}`)}>
                          <div className={cn(ops.text, 'flex flex-wrap items-center gap-2')}>
                            <ToneBadge tone="good">
                              {formatKeyLabel(stringValue(edge.relationship_type, 'Relation'))}
                            </ToneBadge>
                            <span className={ops.text}>
                              {stringValue(edge.relationship_label, 'Confirmed relationship')}
                            </span>
                          </div>
                          <div className={cn(ops.meta, op.above1)}>
                            {stringValue(edge.source_object_type, 'source')}
                            {' -> '}
                            {stringValue(edge.target_object_type, 'target')} · confidence{' '}
                            {formatNumber(Number(edge.confidence_score ?? 0))}
                          </div>
                        </Card>
                      ))}
                    </div>
                  ) : null}
                  {graphCandidateRecords.length ? (
                    <div className="mt-3 space-y-2">
                      {graphCandidateRecords.slice(0, 8).map((candidate, index) => {
                        const id = stringValue(candidate.id, '')
                        const status = stringValue(candidate.candidate_status, 'candidate')
                        return (
                          <Alert
                            tone="warning"
                            density="compact"
                            role="note"
                            key={id || `candidate-${index}`}
                          >
                            <div>
                              <div className="min-w-0">
                                <div className={cn(ops.text, 'flex flex-wrap items-center gap-2')}>
                                  <ToneBadge tone="warn">
                                    {formatKeyLabel(
                                      stringValue(candidate.relation_type, 'Candidate')
                                    )}
                                  </ToneBadge>
                                  <ToneBadge>{formatKeyLabel(status)}</ToneBadge>
                                </div>
                                <div className={cn(ops.strong, op.above1)}>
                                  {stringValue(candidate.relation_label, 'Relationship candidate')}
                                </div>
                                <div className={cn(ops.meta, op.above1)}>
                                  Target:{' '}
                                  {stringValue(
                                    candidate.target_label,
                                    stringValue(candidate.target_object_type, 'Unresolved target')
                                  )}{' '}
                                  · confidence{' '}
                                  {formatNumber(Number(candidate.confidence_score ?? 0))}
                                </div>
                                {candidate.reasoning_summary ? (
                                  <div className={cn(ops.meta, op.above1)}>
                                    {stringValue(candidate.reasoning_summary)}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </Alert>
                        )
                      })}
                    </div>
                  ) : null}
                  <div className="mt-3">
                    <JsonBlock
                      label="Relationship graph and source map"
                      value={{
                        graph: relationshipGraph,
                        source_map: {
                          sources: sourceMapSources,
                          segments: sourceMapSegments,
                        },
                      }}
                    />
                  </div>
                </Card>
              </div>
            ) : null}

            {Object.keys(assetDocumentText).length ? (
              <Card size="sm">
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <SaraIcon name="entity.file" size="md" decorative />
                  <span className={ops.strong}>
                    <LabelWithHelp
                      label="Object-layer raw text (asset source evidence)"
                      help={HELP_TEXT.assetDocumentText}
                    />
                  </span>
                  <ToneBadge tone={rawTextStatus.tone}>{rawTextStatus.label}</ToneBadge>
                  <ToneBadge
                    tone={assetDocumentText.text_exists ? 'good' : 'warn'}
                    help={{
                      title: assetDocumentText.text_exists ? 'Text stored' : 'No stored text',
                      body: HELP_TEXT.assetTextExists,
                    }}
                  >
                    {assetDocumentText.text_exists ? 'Text stored' : 'No stored text'}
                  </ToneBadge>
                  <ToneBadge
                    tone={assetDocumentText.readable_for_ai ? 'good' : 'warn'}
                    help={{
                      title: assetDocumentText.readable_for_ai
                        ? 'AI-readable source'
                        : 'Not AI-readable',
                      body: HELP_TEXT.assetReadableForAi,
                    }}
                  >
                    {assetDocumentText.readable_for_ai ? 'AI-readable source' : 'Not AI-readable'}
                  </ToneBadge>
                  <ToneBadge tone={rawTextStatus.charCount > 0 ? 'good' : 'warn'}>
                    {formatNumber(rawTextStatus.charCount)} chars
                  </ToneBadge>
                  {rawTextStatus.sourceLabel && rawTextStatus.sourceLabel !== '-' ? (
                    <ToneBadge tone="info">{formatKeyLabel(rawTextStatus.sourceLabel)}</ToneBadge>
                  ) : null}
                </div>
                <Card size="sm">
                  <p className={ops.text}>{rawTextStatus.summary}</p>
                  <p className={cn(ops.meta, op.above1)}>{rawTextStatus.detail}</p>
                  {rawTextStatus.latestReason ? (
                    <p className={cn(ops.meta, op.above1)}>{rawTextStatus.latestReason}</p>
                  ) : null}
                </Card>
                {extractedText ? (
                  <div className="mt-3">
                    <Disclosure title="Stored raw text preview">
                      <CodeBlock label="Stored raw text preview" maxHeight="md" wrap>
                        {extractedText.slice(0, 1600)}
                        {extractedText.length > 1600 ? '\n\n[preview truncated]' : ''}
                      </CodeBlock>
                    </Disclosure>
                  </div>
                ) : null}
                {extractionAttempts.length ? (
                  <div className="mt-3">
                    <Disclosure title="Extraction attempts">
                      <JsonBlock
                        label="Extraction attempts"
                        value={{ extraction_attempts: extractionAttempts }}
                      />
                    </Disclosure>
                  </div>
                ) : null}
              </Card>
            ) : null}
          </div>
        ) : (
          <StateNotice
            kind="empty"
            message="Select an object from Object Coverage to inspect the human summary and raw debug data."
          />
        )}
      </PanelCard>
    )
  }

  const renderToolMapping = () => (
    <Card size="md">
      <Disclosure title="Tool mapping debug" help={HELP_TEXT.toolMapping}>
        <div className={op.tableFrame}>
          <Table density="dense">
            <TableHeader>
              <TableRow>
                <TableHead className="whitespace-nowrap">Object type</TableHead>
                <TableHead className="whitespace-nowrap">Requested tool</TableHead>
                <TableHead className="whitespace-nowrap">Available</TableHead>
                <TableHead numeric className="whitespace-nowrap">
                  Projection count
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={4}
              emptyState={{
                state: 'empty',
                title: 'No tool mappings recorded.',
                description: null,
              }}
            >
              {(toolMapping?.mappings ?? []).map((mapping) => (
                <TableRow key={`${mapping.object_type}:${mapping.requested_tool}`}>
                  <TableCell className="whitespace-nowrap">{mapping.object_type}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    <span className={cn(ops.meta, ops.mono)}>{mapping.requested_tool}</span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    <ToneBadge tone={mapping.available ? 'good' : 'bad'}>
                      {mapping.available ? 'Available' : 'Missing tool'}
                    </ToneBadge>
                  </TableCell>
                  <TableCell numeric className="whitespace-nowrap">
                    {formatNumber(mapping.missing_projection_count)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Disclosure>
    </Card>
  )

  const renderActivationDialog = () => {
    if (!activationCandidate) return null
    const active = activeForRuntime(activationCandidate.runtime_key)
    const evalSummary = revisionEvalSummary(activationCandidate)
    const liveEnabled = liveForRuntime(activationCandidate.runtime_key)

    return (
      <Dialog open onOpenChange={(next) => (next ? undefined : setActivationCandidate(null))}>
        <DialogContent
          title={`Activate ${runtimeName(activationCandidate.runtime_key)} v${activationCandidate.version}?`}
          description="Review what changes before this draft becomes the active prompt revision."
          closeLabel="Close"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Metric
              label="Runtime execution"
              value={liveEnabled ? 'Live' : 'Disabled'}
              help={HELP_TEXT.liveRuntime}
              tone={liveEnabled ? 'good' : 'warn'}
            />
            <Metric
              label="Tests passed/failed"
              value={`${evalSummary.passed}/${evalSummary.failed}`}
              help={HELP_TEXT.evalResult}
              tone={evalSummary.failed ? 'bad' : evalSummary.total ? 'good' : 'warn'}
            />
            <Metric
              label="Current active revision"
              value={active ? `v${active.version}` : 'None'}
              help={HELP_TEXT.activePrompt}
            />
            <Metric
              label="This draft affects"
              value={runtimeName(activationCandidate.runtime_key)}
              help={HELP_TEXT.promptDebug}
            />
          </div>

          <Alert tone="warning" density="compact" role="note" className="mt-4">
            <div>
              <ul className="list-disc space-y-1 pl-5">
                <li>This only marks the draft as the selected revision for this prompt runtime.</li>
                <li>It archives the previous active revision for the same runtime and prompt.</li>
                <li>It does not enable live Prompt 1 or Prompt 2 execution.</li>
                <li>Rollback is done by activating another revision.</li>
              </ul>
            </div>
          </Alert>

          <DialogFooter>
            <Button
              onClick={() => setActivationCandidate(null)}
              variant="neutral"
              disabled={promptActionLoading}
              size="sm"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void confirmActivateDraft()}
              disabled={promptActionLoading}
              size="sm"
              leadingIcon="status.success"
            >
              Confirm activation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  const firstLoad = loading && !generatedAt

  return (
    <OperationsPage
      wide
      title="Object AI Workbench"
      description="Human-readable prepared metadata state, prompt runtime selection, test cases, issues, and debug inspection."
      actions={
        <Button
          onClick={() => void load()}
          loading={loading}
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
        >
          Refresh
        </Button>
      }
    >
      {error ? <Alert tone="danger" icon="status.danger" description={error} /> : null}

      {firstLoad ? <LoadingRows label="Object AI Workbench" rows={2} /> : renderAtAGlance()}
      {renderTabs(firstLoad)}

      <p className={ops.meta}>Last refreshed: {formatDate(generatedAt)}</p>

      {renderActivationDialog()}
    </OperationsPage>
  )
}
