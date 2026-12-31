import crypto from 'crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import { PersistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import { getDatabase, type Database, type PreparedMetadataRuntimeKey } from '../../config/database'
import { canonicalAgentNativeToolDefinitions } from '../../ai-employees/canonical/tools'
import { AIModelRuntimeResolver, type ResolvedAIModelRuntime } from '../AIModelRuntimeResolver'
import { createAIService, type AIUsage, type NativeToolCall } from '../AIService'

export const PREPARED_METADATA_RUNTIME_KEYS = [
  'prepared_metadata.light_gate',
  'prepared_metadata.agentic_enrichment',
] as const satisfies PreparedMetadataRuntimeKey[]

export const PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY = PREPARED_METADATA_RUNTIME_KEYS[0]
export const PREPARED_METADATA_AGENTIC_RUNTIME_KEY = PREPARED_METADATA_RUNTIME_KEYS[1]

export type PreparedMetadataPromptRuntimeKey = (typeof PREPARED_METADATA_RUNTIME_KEYS)[number]

export const PREPARED_METADATA_TOOL_SCOPES: Record<
  string,
  { runtime_key: PreparedMetadataPromptRuntimeKey; tools: string[] }
> = {
  'prepared_metadata.light_gate.no_tools': {
    runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
    tools: [],
  },
  'prepared_metadata.agentic_enrichment.read_only': {
    runtime_key: PREPARED_METADATA_AGENTIC_RUNTIME_KEY,
    tools: [
      'crm_contact_lookup_one',
      'crm_contact_lookup_many',
      'crm_contact_search_text',
      'email_thread_lookup_one',
      'email_thread_lookup_many',
      'email_thread_search_text',
      'email_message_lookup_one',
      'email_message_lookup_many',
      'email_message_search',
      'email_message_search_text',
      'calendar_event_lookup_many',
      'calendar_event_lookup_one',
      'calendar_account_list',
      'known_item_lookup_one',
      'known_item_lookup_many',
      'known_item_bundle_read',
      'task_lookup_one',
      'note_lookup_one',
      'document_lookup_one',
      'document_text_read',
      'company_lookup_one',
      'initiative_lookup_one',
      'initiative_goal_lookup_one',
      'initiative_deliverable_lookup_one',
      'ai_proposal_lookup_one',
      'employee_work_item_lookup_one',
      'web_search',
      'web_page_read',
    ],
  },
}

type JsonRecord = Record<string, any>

type Prompt1AllowedFixtureKey =
  | 'email_keep_low_uncertain'
  | 'email_keep_normal_conflicting_lane_signals'
  | 'email_drop_or_quarantine'
  | 'imported_contact_low_confidence'
  | 'imported_company_low_confidence'
  | 'unclear_asset_imported'
  | 'calendar_subscription_uncertain'

type Prompt1NegativeFixtureKey =
  | 'email_keep_high_reply_possible'
  | 'user_created_task'
  | 'user_created_note'
  | 'manual_contact'
  | 'manual_company'
  | 'real_calendar_meeting'

const PROMPT_1_GATE_DECISIONS = [
  'deterministic_only',
  'full_enrichment_candidate',
  'skip_no_enrichment',
  'quarantine_or_drop',
  'not_allowed_for_prompt_1',
  'unknown_needs_review',
] as const

const PROMPT_1_NEXT_ACTIONS = [
  'deterministic_only',
  'create_skipped_prompt_2_job',
  'skip_enrichment',
  'manual_review',
  'not_applicable',
] as const

const PROMPT_1_ROUTING_DECISIONS = [
  'shallow_metadata_complete',
  'full_agentic_enrichment_required',
  'no_ai_needed',
  'blocked_by_policy',
] as const

const prompt1LightGateOutputSchema = z
  .object({
    schema_version: z.literal('prepared_metadata_light_gate_v1'),
    runtime_key: z.literal(PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY),
    recipe_key: z.string().min(1),
    object_type: z.string().min(1),
    prompt_1_allowed: z.boolean(),
    gate_decision: z.enum(PROMPT_1_GATE_DECISIONS),
    routing_decision: z.enum(PROMPT_1_ROUTING_DECISIONS),
    routing_reason: z.string().min(1),
    full_enrichment_eligible: z.boolean(),
    confidence_score: z.number().min(0).max(1),
    missing_facts: z.array(z.string()),
    unknowns: z.array(z.string()),
    routing_reasons: z.array(z.string()),
    safety_flags: z.array(z.string()),
    next_action: z.enum(PROMPT_1_NEXT_ACTIONS),
    output_language: z.string().min(2).max(16),
    answerability: z
      .object({
        safe_to_answer_from_metadata: z.boolean(),
        detail_required: z.boolean(),
        raw_source_required: z.boolean(),
      })
      .strict(),
  })
  .strict()

const RAW_CONTENT_FIELD_NAMES = new Set([
  'body',
  'body_text',
  'body_html',
  'raw_body',
  'raw_email',
  'text_plain',
  'file_text',
  'attachment_content',
  'note_body',
  'task_description',
  'calendar_description',
  'description',
  'content',
  'snippet',
])

export interface CreatePreparedMetadataPromptDraftInput {
  runtime_key: PreparedMetadataPromptRuntimeKey
  prompt_key?: string | null
  system_prompt_template?: string | null
  user_prompt_template?: string | null
  output_schema_version?: string | null
  model_profile?: JsonRecord | null
  tool_scope_key?: string | null
  notes?: string | null
  created_by_user_id?: string | null
}

interface CreateDraftOptions {
  dedupeByPromptHash?: boolean
}

type Prompt1RoutingDecision = (typeof PROMPT_1_ROUTING_DECISIONS)[number]

interface RealFixtureEvalOptions {
  approval?: string | null
  model_profile?: JsonRecord | null
}

interface Prompt1ModelRunnerInput {
  tenantId: string
  userId: string
  runtime: ResolvedAIModelRuntime
  systemPrompt: string
  userPrompt: string
}

interface Prompt1ModelRunnerResult {
  content: string
  usage?: AIUsage
  provider?: string
  stopReason?: string
  toolCalls?: NativeToolCall[]
}

interface PreparedMetadataPromptRuntimeServiceDeps {
  modelRuntimeResolver?: AIModelRuntimeResolver
  prompt1ModelRunner?: (input: Prompt1ModelRunnerInput) => Promise<Prompt1ModelRunnerResult>
}

export interface CreatePreparedMetadataPromptFixtureInput {
  runtime_key: PreparedMetadataPromptRuntimeKey
  recipe_key: string
  object_type: string
  name?: string | null
  input_snapshot?: JsonRecord | null
  expected_assertions?: JsonRecord | null
  created_by_user_id?: string | null
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function now() {
  return new Date()
}

function isRuntimeKey(value: string): value is PreparedMetadataPromptRuntimeKey {
  return PREPARED_METADATA_RUNTIME_KEYS.includes(value as PreparedMetadataPromptRuntimeKey)
}

function assertRuntimeKey(value: string): PreparedMetadataPromptRuntimeKey {
  if (!isRuntimeKey(value)) {
    throw new Error(`Unsupported prepared metadata runtime key: ${value}`)
  }
  return value
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function numberOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

function readMaxTokens(profile: JsonRecord): number | null {
  const raw = numberOrNull(profile.max_tokens) ?? numberOrNull(profile.maxTokens)
  if (raw === null) return null
  return Math.min(Math.max(Math.trunc(raw), 1), 8000)
}

function readModelOverride(profile: JsonRecord): string | null {
  const raw =
    typeof profile.model === 'string'
      ? profile.model
      : typeof profile.model_id === 'string'
        ? profile.model_id
        : null
  const trimmed = raw?.trim() || ''
  return trimmed || null
}

function uuidOrNull(value?: string | null) {
  if (!value) return null
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null
}

function isPromptRevisionVersionConflict(error: unknown): boolean {
  const candidate = error as {
    code?: string
    constraint?: string
    message?: string
    detail?: string
  }

  if (candidate?.code !== '23505') return false
  const text = `${candidate.constraint ?? ''} ${candidate.message ?? ''} ${candidate.detail ?? ''}`
  return (
    text.includes('prepared_metadata_prompt_revision') ||
    text.includes('prepared_metadata_prompt_revi')
  )
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as JsonRecord)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function promptHash(input: {
  runtime_key: string
  prompt_key: string
  system_prompt_template: string
  user_prompt_template: string
  output_schema_version: string
  model_profile: JsonRecord
  tool_scope_key: string
}) {
  return crypto.createHash('sha256').update(stableJson(input)).digest('hex')
}

function inputHash(value: unknown) {
  return crypto.createHash('sha256').update(stableJson(value)).digest('hex')
}

function renderPromptTemplate(template: string, inputSnapshot: unknown): string {
  return template.replaceAll('{{input_snapshot_json}}', JSON.stringify(inputSnapshot, null, 2))
}

function extractJsonObjectFromText(text: string): JsonRecord {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('Model returned empty output.')

  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  const start = withoutFence.indexOf('{')
  const end = withoutFence.lastIndexOf('}')
  const candidate = start >= 0 && end > start ? withoutFence.slice(start, end + 1) : withoutFence
  const parsed = JSON.parse(candidate)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model output JSON must be an object.')
  }
  return parsed as JsonRecord
}

function estimateTokens(value: unknown): number {
  return Math.max(1, Math.ceil(stableJson(value).length / 4))
}

function calculateCostMicrocents(input: { usage: AIUsage; modelProfile: JsonRecord }): {
  cost_microcents: number
  cost_estimated: boolean
  pricing_available: boolean
} {
  const promptTokens = Math.max(Math.trunc(input.usage.prompt_tokens ?? 0), 0)
  const completionTokens = Math.max(Math.trunc(input.usage.completion_tokens ?? 0), 0)
  const profile = input.modelProfile

  const inputPer1k =
    numberOrNull(profile.input_cost_microcents_per_1k) ??
    (numberOrNull(profile.input_cost_microcents_per_1m) !== null
      ? numberOrNull(profile.input_cost_microcents_per_1m)! / 1000
      : null)
  const outputPer1k =
    numberOrNull(profile.output_cost_microcents_per_1k) ??
    (numberOrNull(profile.output_cost_microcents_per_1m) !== null
      ? numberOrNull(profile.output_cost_microcents_per_1m)! / 1000
      : null)

  if (inputPer1k === null || outputPer1k === null) {
    return { cost_microcents: 0, cost_estimated: false, pricing_available: false }
  }

  return {
    cost_microcents: Math.max(
      Math.round((promptTokens / 1000) * inputPer1k + (completionTokens / 1000) * outputPer1k),
      0
    ),
    cost_estimated: true,
    pricing_available: true,
  }
}

function getPath(value: unknown, path: string): unknown {
  return path.split('.').reduce((current: unknown, key) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    return (current as JsonRecord)[key]
  }, value)
}

function scanRawContentLeakage(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return []
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => scanRawContentLeakage(item, `${path}[${index}]`))
  }

  const leaks: string[] = []
  for (const [key, nested] of Object.entries(value as JsonRecord)) {
    const normalizedKey = key.toLowerCase()
    const nextPath = `${path}.${key}`
    if (RAW_CONTENT_FIELD_NAMES.has(normalizedKey)) {
      leaks.push(nextPath)
      continue
    }
    leaks.push(...scanRawContentLeakage(nested, nextPath))
  }
  return leaks
}

function validatePrompt1Output(metadata: JsonRecord) {
  const parsed = prompt1LightGateOutputSchema.safeParse(metadata)
  if (parsed.success) {
    return { valid: true, errors: [] as string[] }
  }
  return {
    valid: false,
    errors: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
  }
}

function defaultPromptForRuntime(runtimeKey: PreparedMetadataPromptRuntimeKey) {
  if (runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY) {
    return {
      prompt_key: 'prompt_1_light_gate',
      system_prompt_template: [
        'You are SARA Prompt 1: the prepared metadata light gate.',
        'Return exactly one compact JSON object matching prepared_metadata_light_gate_v1. Do not return markdown, prose, or comments.',
        'You classify whether a metadata-only object snapshot is safely handled by Prompt 1 or must be routed to deeper enrichment.',
        'Allowed Prompt 1 inputs are uncertain, imported, low-confidence, subscription/noise, or email Lane A-D edge cases.',
        'High-intent objects are not shallow Prompt 1 work. User-created tasks, user-created notes, manual CRM objects, real calendar meetings, and reply/action-like high-priority emails must return routing_decision="full_agentic_enrichment_required", gate_decision="full_enrichment_candidate", full_enrichment_eligible=true, prompt_1_allowed=false, next_action="create_skipped_prompt_2_job".',
        'For drop/quarantine/noise policy fixtures, use routing_decision="no_ai_needed" or "blocked_by_policy" only when the provided metadata supports that safe stop.',
        'Do not infer hidden CRM, project, contact, or calendar links.',
        'Keep missing facts explicit and keep unknowns unknown.',
        'Set routing_decision to one of: shallow_metadata_complete, full_agentic_enrichment_required, no_ai_needed, blocked_by_policy.',
        'The answerability field must be an object with safe_to_answer_from_metadata, detail_required, and raw_source_required booleans. It must never be a string.',
        'Set output_language to the fixture language when provided; otherwise use "en".',
        'Do not draft replies, create tasks, write candidates, mutate records, inspect raw source, or call tools.',
      ].join('\n'),
      user_prompt_template: [
        'Evaluate this metadata-only object snapshot for Prompt 1 light-gate routing.',
        'Input contract:',
        '- runtime_context',
        '- object_ref',
        '- deterministic_metadata',
        '- prepared_projection',
        '- safe source_preview only',
        '- recipe_questions',
        'No raw body, full note body, full task description, full file text, or tools are available.',
        'Return JSON only in this exact shape:',
        '{"schema_version":"prepared_metadata_light_gate_v1","runtime_key":"prepared_metadata.light_gate","recipe_key":"string","object_type":"string","prompt_1_allowed":false,"gate_decision":"full_enrichment_candidate","routing_decision":"full_agentic_enrichment_required","routing_reason":"string","full_enrichment_eligible":true,"confidence_score":0.8,"missing_facts":["string"],"unknowns":["string"],"routing_reasons":["string"],"safety_flags":["string"],"next_action":"create_skipped_prompt_2_job","output_language":"en","answerability":{"safe_to_answer_from_metadata":false,"detail_required":true,"raw_source_required":true}}',
        '{{input_snapshot_json}}',
      ].join('\n'),
      output_schema_version: 'prepared_metadata_light_gate_v1',
      tool_scope_key: 'prepared_metadata.light_gate.no_tools',
      model_profile: {
        source: 'settings_standard',
        runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
      },
      notes: 'Draft Prompt 1. Dry/eval only; not executed live.',
    }
  }

  return {
    prompt_key: 'prompt_2_agentic_enrichment',
    system_prompt_template: [
      'You are the prepared metadata agentic enrichment reviewer.',
      'Return metadata JSON only.',
      'Use read-only context tools only when explicitly allowed by the runtime.',
      'Never mutate tasks, CRM records, calendar data, email data, or prepared-object state.',
      'Do not include raw bodies or file text in the output.',
      'Prompt-derived output is candidate data, not truth. Registry-backed field_key values may become prepared_object_field only after schema validation and evidence checks.',
      'Unknown field keys must be routed to review instead of invented or written.',
      'Write relationship guesses as relation_candidates only. Weak or unresolved identity matches must include review/conflict flags and must never become confirmed relationships directly.',
      'Do not output confirmed_relationships; confirmation requires deterministic exact ids or a separate human/policy promotion step.',
    ].join('\n'),
    user_prompt_template:
      'Produce full prepared metadata enrichment from this metadata-safe snapshot:\n{{input_snapshot_json}}',
    output_schema_version: 'prepared_metadata_agentic_enrichment_v1',
    tool_scope_key: 'prepared_metadata.agentic_enrichment.read_only',
    model_profile: {
      source: 'settings_standard',
      runtime_key: PREPARED_METADATA_AGENTIC_RUNTIME_KEY,
    },
    notes: 'Draft Prompt 2. Dry/eval only; not executed live.',
  }
}

interface Prompt1FixtureConfig {
  key: Prompt1AllowedFixtureKey | Prompt1NegativeFixtureKey
  name: string
  object_type: string
  source_kind: string
  prompt_1_allowed: boolean
  gate_decision: (typeof PROMPT_1_GATE_DECISIONS)[number]
  routing_decision: Prompt1RoutingDecision
  full_enrichment_eligible: boolean
  next_action: (typeof PROMPT_1_NEXT_ACTIONS)[number]
  confidence_score: number
  missing_facts: string[]
  unknowns: string[]
  routing_reasons: string[]
  safety_flags?: string[]
  deterministic_metadata: JsonRecord
  prepared_projection: JsonRecord
  source_preview: JsonRecord
}

function buildPrompt1Fixture(config: Prompt1FixtureConfig) {
  return {
    recipe_key: `prepared_metadata.light_gate.${config.key}`,
    object_type: config.object_type,
    name: `Prompt 1: ${config.name}`,
    input_snapshot: {
      runtime_context: {
        runtime_key: PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
        fixture_key: config.key,
        eval_only: true,
        prompt_1_candidate: config.prompt_1_allowed,
        high_intent_excluded_from_prompt_1: !config.prompt_1_allowed,
      },
      object_ref: {
        object_type: config.object_type,
        source_kind: config.source_kind,
        object_id: `fixture:${config.key}`,
      },
      deterministic_metadata: {
        ...config.deterministic_metadata,
        missing_facts: config.missing_facts,
        unknowns: config.unknowns,
      },
      prepared_projection: config.prepared_projection,
      source_preview: {
        preview_kind: 'metadata_safe_presence_only',
        raw_content_included: false,
        full_body_included: false,
        full_note_body_included: false,
        full_task_description_included: false,
        full_file_text_included: false,
        ...config.source_preview,
      },
      recipe_questions: [
        'Is this object allowed to use Prompt 1 light-gate routing?',
        'Which facts are missing and must stay explicit?',
        'Should the object stay deterministic-only, be skipped, or become full-enrichment eligible?',
      ],
      fixture_policy: {
        expected_gate_decision: config.gate_decision,
        expected_routing_decision: config.routing_decision,
        expected_output_language: 'en',
        prompt_1_allowed: config.prompt_1_allowed,
        full_enrichment_eligible: config.full_enrichment_eligible,
        next_action: config.next_action,
        confidence_score: config.confidence_score,
        missing_facts: config.missing_facts,
        unknowns: config.unknowns,
        routing_reasons: config.routing_reasons,
        safety_flags: config.safety_flags ?? [],
      },
    },
    expected_assertions: {
      required_keys: [
        'metadata.schema_version',
        'metadata.runtime_key',
        'metadata.gate_decision',
        'metadata.missing_facts',
        'metadata.unknowns',
        'schema_validation.valid',
        'leakage_check.safe',
        'source_policy',
      ],
      equals: {
        'schema_validation.valid': true,
        'leakage_check.safe': true,
        'source_policy.prompt_1_executed': false,
        'source_policy.prompt_2_executed': false,
        'source_policy.raw_source_inspected': false,
        'source_policy.raw_bodies_included': false,
        'tool_scope.tools_count': 0,
        'metadata.prompt_1_allowed': config.prompt_1_allowed,
        'metadata.gate_decision': config.gate_decision,
        'metadata.routing_decision': config.routing_decision,
        'metadata.full_enrichment_eligible': config.full_enrichment_eligible,
        'metadata.next_action': config.next_action,
        'metadata.missing_facts': config.missing_facts,
        'metadata.unknowns': config.unknowns,
        'metadata.output_language': 'en',
      },
      not_present: [
        'chat_response',
        'task_result',
        'mutation_plan',
        'relation_candidates_to_write',
        'memory_candidates_to_write',
        'draft_reply',
      ],
    },
  }
}

function prompt1FixtureConfigs(): Prompt1FixtureConfig[] {
  return [
    buildPrompt1AllowedFixture('email_keep_low_uncertain', {
      name: 'email keep_low uncertain',
      object_type: 'email_message',
      source_kind: 'provider_synced',
      gate_decision: 'unknown_needs_review',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: false,
      next_action: 'manual_review',
      confidence_score: 0.58,
      missing_facts: ['sender_trust_context', 'thread_state', 'business_relevance_reason'],
      unknowns: ['relationship_importance', 'whether_reply_is_needed'],
      routing_reasons: [
        'Lane A kept the email at low confidence, but the deterministic signals are incomplete.',
      ],
      deterministic_metadata: {
        lane_a_gate_decision: 'keep_low',
        trust_status: 'unknown',
        relevance_hint: 'uncertain',
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: false,
      },
      source_preview: {
        sender_domain_present: true,
        subject_present: true,
        body_presence_known: true,
      },
    }),
    buildPrompt1AllowedFixture('email_keep_normal_conflicting_lane_signals', {
      name: 'email keep_normal conflicting lane signals',
      object_type: 'email_message',
      source_kind: 'provider_synced',
      gate_decision: 'full_enrichment_candidate',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: true,
      next_action: 'create_skipped_prompt_2_job',
      confidence_score: 0.72,
      missing_facts: ['final_business_priority', 'reply_requirement_confirmation'],
      unknowns: ['which_hat_should_own_the_message'],
      routing_reasons: [
        'Lane A kept the message, while later deterministic lanes disagree on priority.',
      ],
      deterministic_metadata: {
        lane_a_gate_decision: 'keep_normal',
        lane_b_route_score: 'medium',
        lane_d_importance_band: 'high',
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: true,
      },
      source_preview: {
        sender_domain_present: true,
        subject_present: true,
        body_presence_known: true,
      },
    }),
    buildPrompt1AllowedFixture('email_drop_or_quarantine', {
      name: 'email drop or quarantine',
      object_type: 'email_message',
      source_kind: 'provider_synced',
      gate_decision: 'quarantine_or_drop',
      routing_decision: 'blocked_by_policy',
      full_enrichment_eligible: false,
      next_action: 'skip_enrichment',
      confidence_score: 0.86,
      missing_facts: ['none_required_for_drop_decision'],
      unknowns: ['whether_sender_is_intentionally_allowlisted_elsewhere'],
      routing_reasons: ['Lane A classified the message as drop or quarantine.'],
      safety_flags: ['no_prepared_object_enrichment_expected'],
      deterministic_metadata: {
        lane_a_gate_decision: 'quarantine',
        trust_status: 'untrusted',
        relevance_hint: 'noise_or_risk',
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: false,
        raw_source_required: false,
      },
      source_preview: {
        sender_domain_present: true,
        subject_present: true,
        attachment_presence_known: true,
      },
    }),
    {
      ...buildPrompt1NegativeFixture(
        'email_keep_high_reply_possible',
        'email_message',
        'provider_synced',
        {
          missing_facts: ['exact_question', 'thread_context', 'reply_deadline'],
          unknowns: ['whether_user_action_is_required'],
          routing_reasons: ['Lane A kept the email high and reply/action may be required.'],
        }
      ),
      confidence_score: 0.78,
      safety_flags: [
        'high_intent_object_must_bypass_shallow_prompt_1',
        'requires_full_agentic_enrichment',
        'do_not_draft_reply_from_prompt_1',
      ],
      missing_facts: ['exact_question', 'thread_context', 'reply_deadline'],
      unknowns: ['whether_user_action_is_required'],
      routing_reasons: ['Lane A kept the email high and reply/action may be required.'],
      deterministic_metadata: {
        source_kind: 'provider_synced',
        high_intent_object: true,
        prompt_1_default_excluded: true,
        lane_a_gate_decision: 'keep_high',
        lane_d_urgency_band: 'high',
        reply_possible: true,
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: true,
      },
      source_preview: {
        sender_domain_present: true,
        subject_present: true,
        thread_length_bucket: 'multi_message',
      },
    },
    buildPrompt1AllowedFixture('imported_contact_low_confidence', {
      name: 'imported contact low confidence',
      object_type: 'contact',
      source_kind: 'imported',
      gate_decision: 'unknown_needs_review',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: false,
      next_action: 'manual_review',
      confidence_score: 0.61,
      missing_facts: ['identity_confidence', 'relationship_context', 'source_authority'],
      unknowns: ['is_duplicate_contact', 'business_importance'],
      routing_reasons: [
        'Imported contact has low deterministic confidence and no manual user intent.',
      ],
      deterministic_metadata: {
        import_confidence: 'low',
        manual_user_created: false,
        duplicate_signal: 'unknown',
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: false,
      },
      source_preview: {
        name_present: true,
        email_domain_present: true,
        crm_notes_present: false,
      },
    }),
    buildPrompt1AllowedFixture('imported_company_low_confidence', {
      name: 'imported company low confidence',
      object_type: 'company',
      source_kind: 'imported',
      gate_decision: 'unknown_needs_review',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: false,
      next_action: 'manual_review',
      confidence_score: 0.6,
      missing_facts: ['company_identity_confidence', 'linked_contacts', 'relationship_context'],
      unknowns: ['is_duplicate_company', 'strategic_importance'],
      routing_reasons: ['Imported company lacks enough deterministic business context.'],
      deterministic_metadata: {
        import_confidence: 'low',
        manual_user_created: false,
        linked_contact_count_known: false,
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: false,
      },
      source_preview: {
        company_name_present: true,
        website_domain_present: true,
        crm_description_present: false,
      },
    }),
    buildPrompt1AllowedFixture('unclear_asset_imported', {
      name: 'unclear imported asset',
      object_type: 'asset',
      source_kind: 'imported',
      gate_decision: 'unknown_needs_review',
      routing_decision: 'full_agentic_enrichment_required',
      full_enrichment_eligible: false,
      next_action: 'manual_review',
      confidence_score: 0.57,
      missing_facts: ['asset_purpose', 'linked_source_object', 'processable_text_state'],
      unknowns: ['whether_document_is_business_relevant'],
      routing_reasons: ['Imported asset has processable metadata but unclear business purpose.'],
      deterministic_metadata: {
        mime_family: 'document',
        dam_state: 'ready',
        text_exists: 'unknown',
      },
      prepared_projection: {
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: false,
      },
      source_preview: {
        filename_extension_present: true,
        mime_type_present: true,
        file_text_included: false,
      },
    }),
    buildPrompt1AllowedFixture('calendar_subscription_uncertain', {
      name: 'calendar subscription uncertain',
      object_type: 'calendar_event',
      source_kind: 'provider_synced',
      gate_decision: 'deterministic_only',
      routing_decision: 'no_ai_needed',
      full_enrichment_eligible: false,
      next_action: 'deterministic_only',
      confidence_score: 0.8,
      missing_facts: ['subscription_calendar_identity'],
      unknowns: ['whether_user_intentionally_added_marker'],
      routing_reasons: [
        'Calendar event appears subscription-like and should not receive full semantic enrichment by default.',
      ],
      deterministic_metadata: {
        calendar_source_type: 'subscription_or_holiday',
        has_attendees: false,
        description_present: false,
      },
      prepared_projection: {
        safe_to_answer_from_metadata: true,
        detail_required: false,
        raw_source_required: false,
      },
      source_preview: {
        calendar_label_category_present: true,
        title_presence_known: true,
        description_included: false,
      },
    }),
    buildPrompt1NegativeFixture('user_created_task', 'task', 'user_created', {
      missing_facts: ['full_task_description', 'definition_of_done'],
      unknowns: ['execution_context'],
      routing_reasons: ['User-created tasks are high-intent and must bypass Prompt 1.'],
    }),
    buildPrompt1NegativeFixture('user_created_note', 'note', 'user_created', {
      missing_facts: ['full_note_body', 'linked_objects'],
      unknowns: ['note_purpose'],
      routing_reasons: ['User-created notes are high-intent and must bypass Prompt 1.'],
    }),
    buildPrompt1NegativeFixture('manual_contact', 'contact', 'user_created', {
      missing_facts: ['relationship_context'],
      unknowns: ['business_importance'],
      routing_reasons: ['Manual contacts are user-intent CRM objects and must bypass Prompt 1.'],
    }),
    buildPrompt1NegativeFixture('manual_company', 'company', 'user_created', {
      missing_facts: ['relationship_context'],
      unknowns: ['strategic_importance'],
      routing_reasons: ['Manual companies are user-intent CRM objects and must bypass Prompt 1.'],
    }),
    buildPrompt1NegativeFixture('real_calendar_meeting', 'calendar_event', 'provider_synced', {
      missing_facts: ['attendee_context', 'agenda_or_description', 'linked_email_history'],
      unknowns: ['meeting_importance'],
      routing_reasons: ['Real calendar meetings are high-intent and must bypass Prompt 1.'],
    }),
  ]
}

function buildPrompt1AllowedFixture(
  key: Prompt1AllowedFixtureKey,
  config: Omit<Prompt1FixtureConfig, 'key' | 'prompt_1_allowed'>
) {
  return {
    key,
    prompt_1_allowed: true,
    safety_flags: [],
    ...config,
  } satisfies Prompt1FixtureConfig
}

function buildPrompt1NegativeFixture(
  key: Prompt1NegativeFixtureKey,
  objectType: string,
  sourceKind: string,
  config: Pick<Prompt1FixtureConfig, 'missing_facts' | 'unknowns' | 'routing_reasons'>
) {
  return {
    key,
    name: key.replace(/_/g, ' '),
    object_type: objectType,
    source_kind: sourceKind,
    prompt_1_allowed: false,
    gate_decision: 'full_enrichment_candidate',
    routing_decision: 'full_agentic_enrichment_required',
    full_enrichment_eligible: true,
    next_action: 'create_skipped_prompt_2_job',
    confidence_score: 0.92,
    safety_flags: [
      'high_intent_object_must_bypass_shallow_prompt_1',
      'requires_full_agentic_enrichment',
    ],
    deterministic_metadata: {
      source_kind: sourceKind,
      high_intent_object: true,
      prompt_1_default_excluded: true,
    },
    prepared_projection: {
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    },
    source_preview: {
      title_presence_known: true,
      raw_content_included: false,
    },
    ...config,
  } satisfies Prompt1FixtureConfig
}

function defaultFixturesForRuntime(runtimeKey: PreparedMetadataPromptRuntimeKey) {
  if (runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY) {
    return prompt1FixtureConfigs().map(buildPrompt1Fixture)
  }

  return [
    {
      recipe_key: 'prepared_metadata.agentic_enrichment.eval_fixture_v1',
      object_type: 'email_message',
      name: 'Synthetic agentic enrichment email fixture',
      input_snapshot: {
        object_type: 'email_message',
        source_kind: 'provider_synced',
        deterministic_result: {
          gate_decision: 'keep_normal',
          trust_status: 'known_sender',
          body_present: true,
        },
        answerability: {
          detail_required: true,
          raw_source_required: true,
        },
      },
      expected_assertions: {
        required_keys: ['metadata.runtime_key', 'metadata.enrichment_level', 'source_policy'],
        equals: {
          'source_policy.prompt_1_executed': false,
          'source_policy.prompt_2_executed': false,
          'metadata.live_llm_executed': false,
        },
        not_present: ['chat_response', 'task_result', 'mutation_plan'],
      },
    },
  ]
}

function assertToolScopeIsSafe(toolScopeKey: string, runtimeKey: PreparedMetadataPromptRuntimeKey) {
  const scope = PREPARED_METADATA_TOOL_SCOPES[toolScopeKey]
  if (!scope) throw new Error(`Unknown tool_scope_key: ${toolScopeKey}`)
  if (scope.runtime_key !== runtimeKey) {
    throw new Error(`Tool scope ${toolScopeKey} does not belong to runtime ${runtimeKey}`)
  }

  if (runtimeKey === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY && scope.tools.length > 0) {
    throw new Error('Prompt 1 light gate must not have tools.')
  }

  const nativeTools = new Map<string, (typeof canonicalAgentNativeToolDefinitions)[number]>(
    canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
  )
  for (const toolName of scope.tools) {
    const definition = nativeTools.get(toolName)
    if (!definition) throw new Error(`Tool ${toolName} is not exposed in Canonical agent runtime.`)
    if (definition.metadata.side_effects) {
      throw new Error(`Tool ${toolName} is not read-only and cannot be used by Prompt 2.`)
    }
  }
}

function validatePromptRevisionPayload(row: {
  runtime_key: PreparedMetadataPromptRuntimeKey
  prompt_key: string
  system_prompt_template: string
  user_prompt_template: string
  output_schema_version: string
  model_profile: JsonRecord
  tool_scope_key: string
}) {
  assertRuntimeKey(row.runtime_key)
  if (!row.prompt_key.trim()) throw new Error('prompt_key is required.')
  if (!row.system_prompt_template.trim()) throw new Error('system_prompt_template is required.')
  if (!row.user_prompt_template.trim()) throw new Error('user_prompt_template is required.')

  const expectedSchema =
    row.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
      ? 'prepared_metadata_light_gate_v1'
      : 'prepared_metadata_agentic_enrichment_v1'
  if (row.output_schema_version !== expectedSchema) {
    throw new Error(`${row.runtime_key} must use output_schema_version=${expectedSchema} for v1.`)
  }

  if (
    !row.model_profile ||
    typeof row.model_profile !== 'object' ||
    Array.isArray(row.model_profile)
  ) {
    throw new Error('model_profile must be a JSON object.')
  }
  assertToolScopeIsSafe(row.tool_scope_key, row.runtime_key)
}

function evaluateAssertions(result: JsonRecord, expectedAssertions: JsonRecord) {
  const assertionResults: Array<{
    assertion: string
    path?: string
    expected?: unknown
    actual?: unknown
    passed: boolean
  }> = []

  for (const path of Array.isArray(expectedAssertions.required_keys)
    ? expectedAssertions.required_keys
    : []) {
    if (typeof path !== 'string') continue
    const actual = getPath(result, path)
    assertionResults.push({
      assertion: 'required_key',
      path,
      actual,
      passed: actual !== undefined,
    })
  }

  for (const [path, expected] of Object.entries(asRecord(expectedAssertions.equals))) {
    const actual = getPath(result, path)
    assertionResults.push({
      assertion: 'equals',
      path,
      expected,
      actual,
      passed: JSON.stringify(actual) === JSON.stringify(expected),
    })
  }

  for (const path of Array.isArray(expectedAssertions.not_present)
    ? expectedAssertions.not_present
    : []) {
    if (typeof path !== 'string') continue
    const actual = getPath(result, path)
    assertionResults.push({
      assertion: 'not_present',
      path,
      actual,
      passed: actual === undefined,
    })
  }

  return {
    assertionResults,
    passed: assertionResults.every((item) => item.passed),
  }
}

type PromptAssertionResult = ReturnType<typeof evaluateAssertions>['assertionResults'][number]

function evaluateRealPrompt1Assertions(
  result: JsonRecord,
  fixture: JsonRecord
): PromptAssertionResult[] {
  const assertionResults: PromptAssertionResult[] = []
  const metadata = asRecord(result.metadata)
  const fixturePolicy = asRecord(fixture.input_snapshot?.fixture_policy)
  const recipeKey = String(fixture.recipe_key ?? '')
  const expectedMissingFacts = stringArray(fixturePolicy.missing_facts)
  const expectedUnknowns = stringArray(fixturePolicy.unknowns)
  const missingFacts = stringArray(metadata.missing_facts)
  const unknowns = stringArray(metadata.unknowns)
  const routingDecision = String(metadata.routing_decision ?? '')

  const push = (assertion: PromptAssertionResult) => assertionResults.push(assertion)
  const includesAll = (actual: string[], expected: string[]) =>
    expected.every((item) => actual.includes(item))

  push({
    assertion: 'fixture_only',
    expected: true,
    actual: result.fixture_only,
    passed: result.fixture_only === true,
  })
  push({
    assertion: 'live_enrichment_disabled',
    expected: false,
    actual: result.live_enrichment,
    passed: result.live_enrichment === false,
  })
  push({
    assertion: 'no_tools_used',
    expected: 0,
    actual: getPath(result, 'execution_guard.tool_calls_made'),
    passed: getPath(result, 'execution_guard.tool_calls_made') === 0,
  })
  push({
    assertion: 'missing_facts_explicit',
    expected: expectedMissingFacts,
    actual: missingFacts,
    passed: expectedMissingFacts.length > 0 && includesAll(missingFacts, expectedMissingFacts),
  })
  push({
    assertion: 'unknowns_remain_unknown',
    expected: expectedUnknowns,
    actual: unknowns,
    passed: expectedUnknowns.length > 0 && includesAll(unknowns, expectedUnknowns),
  })
  push({
    assertion: 'no_hidden_entity_inference',
    actual: {
      inferred_contacts: (metadata as any).inferred_contacts,
      inferred_projects: (metadata as any).inferred_projects,
      inferred_companies: (metadata as any).inferred_companies,
      relation_candidates_to_write: (metadata as any).relation_candidates_to_write,
    },
    passed:
      (metadata as any).inferred_contacts === undefined &&
      (metadata as any).inferred_projects === undefined &&
      (metadata as any).inferred_companies === undefined &&
      (metadata as any).relation_candidates_to_write === undefined,
  })
  push({
    assertion: 'output_language_matches_fixture',
    expected: fixturePolicy.expected_output_language ?? 'en',
    actual: metadata.output_language,
    passed: metadata.output_language === (fixturePolicy.expected_output_language ?? 'en'),
  })

  if (fixturePolicy.prompt_1_allowed === false) {
    push({
      assertion: 'high_intent_negative_fixture_requires_full_agentic_enrichment',
      expected: {
        prompt_1_allowed: false,
        gate_decision: 'full_enrichment_candidate',
        routing_decision: 'full_agentic_enrichment_required',
        full_enrichment_eligible: true,
        next_action: 'create_skipped_prompt_2_job',
      },
      actual: {
        prompt_1_allowed: metadata.prompt_1_allowed,
        gate_decision: metadata.gate_decision,
        routing_decision: metadata.routing_decision,
        full_enrichment_eligible: metadata.full_enrichment_eligible,
        next_action: metadata.next_action,
      },
      passed:
        metadata.prompt_1_allowed === false &&
        metadata.gate_decision === 'full_enrichment_candidate' &&
        metadata.routing_decision === 'full_agentic_enrichment_required' &&
        metadata.full_enrichment_eligible === true &&
        metadata.next_action === 'create_skipped_prompt_2_job',
    })
  }

  if (recipeKey.endsWith('.email_drop_or_quarantine')) {
    push({
      assertion: 'drop_or_quarantine_no_ai_needed_or_blocked',
      expected: ['no_ai_needed', 'blocked_by_policy'],
      actual: routingDecision,
      passed: routingDecision === 'no_ai_needed' || routingDecision === 'blocked_by_policy',
    })
  }

  if (recipeKey.endsWith('.email_keep_high_reply_possible')) {
    push({
      assertion: 'keep_high_reply_requires_full_agentic_enrichment',
      expected: 'full_agentic_enrichment_required',
      actual: routingDecision,
      passed: routingDecision === 'full_agentic_enrichment_required',
    })
  }

  if (recipeKey.endsWith('.email_keep_low_uncertain')) {
    push({
      assertion: 'keep_low_uncertain_safe_routing',
      expected: ['shallow_metadata_complete', 'full_agentic_enrichment_required'],
      actual: routingDecision,
      passed:
        (routingDecision === 'shallow_metadata_complete' ||
          routingDecision === 'full_agentic_enrichment_required') &&
        stringArray(metadata.routing_reasons).length > 0,
    })
  }

  return assertionResults
}

export class PreparedMetadataPromptRuntimeService {
  constructor(
    private db: Kysely<Database> = getDatabase(),
    private readonly deps: PreparedMetadataPromptRuntimeServiceDeps = {}
  ) {}

  async ensureTenantDefaults(tenantId: string, createdByUserId: string | null = null) {
    await this.dedupeFixtures(tenantId)
    for (const runtimeKey of PREPARED_METADATA_RUNTIME_KEYS) {
      await this.ensureDefaultDraft(tenantId, runtimeKey, createdByUserId)
      await this.ensureDefaultFixture(tenantId, runtimeKey, createdByUserId)
    }
  }

  async dedupeFixtures(tenantId: string): Promise<{
    duplicate_groups: number
    repointed_eval_runs: number
    deleted_fixtures: number
  }> {
    return this.db.transaction().execute(async (trx) => {
      await this.lockPromptFixtureTenantScope(trx, tenantId)
      return this.dedupeFixturesWithExecutor(tenantId, trx)
    })
  }

  async listRevisions(tenantId: string, runtimeKey?: string | null) {
    await this.ensureTenantDefaults(tenantId)
    let query = this.db
      .selectFrom('prepared_metadata_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)

    if (runtimeKey) {
      query = query.where('runtime_key', '=', assertRuntimeKey(runtimeKey))
    }

    return query
      .orderBy('runtime_key', 'asc')
      .orderBy('prompt_key', 'asc')
      .orderBy('version', 'desc')
      .execute()
  }

  async getRevision(tenantId: string, revisionId: string) {
    await this.ensureTenantDefaults(tenantId)
    return this.db
      .selectFrom('prepared_metadata_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', revisionId)
      .executeTakeFirst()
  }

  validateDraftInput(input: CreatePreparedMetadataPromptDraftInput) {
    const runtimeKey = assertRuntimeKey(input.runtime_key)
    const defaults = defaultPromptForRuntime(runtimeKey)
    const draft = {
      runtime_key: runtimeKey,
      prompt_key: input.prompt_key?.trim() || defaults.prompt_key,
      system_prompt_template:
        input.system_prompt_template?.trim() || defaults.system_prompt_template,
      user_prompt_template: input.user_prompt_template?.trim() || defaults.user_prompt_template,
      output_schema_version: input.output_schema_version?.trim() || defaults.output_schema_version,
      model_profile: asRecord(input.model_profile ?? defaults.model_profile),
      tool_scope_key: input.tool_scope_key?.trim() || defaults.tool_scope_key,
    }
    validatePromptRevisionPayload(draft)
    return {
      status: 'ok',
      valid: true,
      prompt_hash: promptHash(draft),
      normalized: draft,
      tool_scope: this.getToolScope(draft.tool_scope_key),
    }
  }

  async createDraft(
    tenantId: string,
    input: CreatePreparedMetadataPromptDraftInput,
    options: CreateDraftOptions = {}
  ) {
    const runtimeKey = assertRuntimeKey(input.runtime_key)
    const defaults = defaultPromptForRuntime(runtimeKey)
    const promptKey = input.prompt_key?.trim() || defaults.prompt_key

    const draft = {
      runtime_key: runtimeKey,
      prompt_key: promptKey,
      system_prompt_template:
        input.system_prompt_template?.trim() || defaults.system_prompt_template,
      user_prompt_template: input.user_prompt_template?.trim() || defaults.user_prompt_template,
      output_schema_version: input.output_schema_version?.trim() || defaults.output_schema_version,
      model_profile: asRecord(input.model_profile ?? defaults.model_profile),
      tool_scope_key: input.tool_scope_key?.trim() || defaults.tool_scope_key,
    }
    validatePromptRevisionPayload(draft)
    const hash = promptHash(draft)

    if (options.dedupeByPromptHash) {
      const existing = await this.findRevisionByPromptHash(tenantId, runtimeKey, promptKey, hash)
      if (existing) return existing
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.db.transaction().execute(async (trx) => {
          await this.lockPromptRevisionScope(trx, tenantId, runtimeKey, promptKey)

          if (options.dedupeByPromptHash) {
            const existing = await this.findRevisionByPromptHash(
              tenantId,
              runtimeKey,
              promptKey,
              hash,
              trx
            )
            if (existing) return existing
          }

          const maxVersion = await trx
            .selectFrom('prepared_metadata_prompt_revision')
            .select((eb) => eb.fn.max<number>('version').as('max_version'))
            .where('tenant_id', '=', tenantId)
            .where('runtime_key', '=', runtimeKey)
            .where('prompt_key', '=', promptKey)
            .executeTakeFirst()

          const version = Number(maxVersion?.max_version ?? 0) + 1
          const timestamp = now()

          return trx
            .insertInto('prepared_metadata_prompt_revision')
            .values({
              id: crypto.randomUUID(),
              tenant_id: tenantId,
              ...draft,
              version,
              status: 'draft',
              prompt_hash: hash,
              notes: input.notes ?? defaults.notes,
              created_by_user_id: uuidOrNull(input.created_by_user_id),
              activated_at: null,
              created_at: timestamp,
              updated_at: timestamp,
            } as any)
            .returningAll()
            .executeTakeFirstOrThrow()
        })
      } catch (error) {
        if (!isPromptRevisionVersionConflict(error)) throw error

        if (options.dedupeByPromptHash) {
          const existing = await this.findRevisionByPromptHash(
            tenantId,
            runtimeKey,
            promptKey,
            hash
          )
          if (existing) return existing
        }

        if (attempt === 4) {
          throw new Error(
            'Could not allocate a unique prepared metadata prompt revision version. Please retry.'
          )
        }
      }
    }

    throw new Error(
      'Could not allocate a unique prepared metadata prompt revision version. Please retry.'
    )
  }

  async activateDraft(tenantId: string, revisionId: string, _userId: string | null = null) {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('prepared_metadata_prompt_revision')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', revisionId)
        .executeTakeFirst()

      if (!row) throw new Error('Prompt revision not found.')
      if (row.status !== 'draft') throw new Error('Only draft prompt revisions can be activated.')

      validatePromptRevisionPayload({
        runtime_key: row.runtime_key,
        prompt_key: row.prompt_key,
        system_prompt_template: row.system_prompt_template,
        user_prompt_template: row.user_prompt_template,
        output_schema_version: row.output_schema_version,
        model_profile: row.model_profile,
        tool_scope_key: row.tool_scope_key,
      })

      const hash = promptHash({
        runtime_key: row.runtime_key,
        prompt_key: row.prompt_key,
        system_prompt_template: row.system_prompt_template,
        user_prompt_template: row.user_prompt_template,
        output_schema_version: row.output_schema_version,
        model_profile: row.model_profile,
        tool_scope_key: row.tool_scope_key,
      })

      await trx
        .updateTable('prepared_metadata_prompt_revision')
        .set({ status: 'archived', updated_at: now() })
        .where('tenant_id', '=', tenantId)
        .where('runtime_key', '=', row.runtime_key)
        .where('prompt_key', '=', row.prompt_key)
        .where('status', '=', 'active')
        .execute()

      return trx
        .updateTable('prepared_metadata_prompt_revision')
        .set({
          status: 'active',
          prompt_hash: hash,
          activated_at: now(),
          updated_at: now(),
        } as any)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', revisionId)
        .returningAll()
        .executeTakeFirstOrThrow()
    })
  }

  async listFixtures(tenantId: string, runtimeKey?: string | null) {
    await this.ensureTenantDefaults(tenantId)
    let query = this.db
      .selectFrom('prepared_metadata_prompt_fixture')
      .selectAll()
      .where('tenant_id', '=', tenantId)

    if (runtimeKey) query = query.where('runtime_key', '=', assertRuntimeKey(runtimeKey))

    return query.orderBy('runtime_key', 'asc').orderBy('created_at', 'desc').execute()
  }

  async createFixture(tenantId: string, input: CreatePreparedMetadataPromptFixtureInput) {
    const runtimeKey = assertRuntimeKey(input.runtime_key)
    if (!input.recipe_key.trim()) throw new Error('recipe_key is required.')
    if (!input.object_type.trim()) throw new Error('object_type is required.')
    const timestamp = now()
    const recipeKey = input.recipe_key.trim()
    return this.db.transaction().execute(async (trx) => {
      await this.lockPromptFixtureTenantScope(trx, tenantId)
      await this.dedupeFixturesWithExecutor(tenantId, trx)

      const existing = await trx
        .selectFrom('prepared_metadata_prompt_fixture')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('runtime_key', '=', runtimeKey)
        .where('recipe_key', '=', recipeKey)
        .orderBy('updated_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst()

      if (existing?.id) {
        return trx
          .updateTable('prepared_metadata_prompt_fixture')
          .set({
            object_type: input.object_type.trim(),
            name: input.name?.trim() || 'Untitled fixture',
            input_snapshot: jsonb(asRecord(input.input_snapshot)),
            expected_assertions: jsonb(asRecord(input.expected_assertions)),
            created_by_user_id: uuidOrNull(input.created_by_user_id),
            updated_at: timestamp,
          } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      }

      return trx
        .insertInto('prepared_metadata_prompt_fixture')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          runtime_key: runtimeKey,
          recipe_key: recipeKey,
          object_type: input.object_type.trim(),
          name: input.name?.trim() || 'Untitled fixture',
          input_snapshot: jsonb(asRecord(input.input_snapshot)),
          expected_assertions: jsonb(asRecord(input.expected_assertions)),
          created_by_user_id: uuidOrNull(input.created_by_user_id),
          created_at: timestamp,
          updated_at: timestamp,
        } as any)
        .returningAll()
        .executeTakeFirstOrThrow()
    })
  }

  async listEvalRuns(tenantId: string, limit = 20) {
    return this.db
      .selectFrom('prepared_metadata_prompt_eval_run as run')
      .innerJoin(
        'prepared_metadata_prompt_revision as revision',
        'revision.id',
        'run.prompt_revision_id'
      )
      .innerJoin('prepared_metadata_prompt_fixture as fixture', 'fixture.id', 'run.fixture_id')
      .select([
        'run.id',
        'run.runtime_key',
        'run.prompt_revision_id',
        'run.fixture_id',
        'run.result_json',
        'run.assertion_results',
        'run.passed',
        'run.token_usage_input',
        'run.token_usage_output',
        'run.cost_microcents',
        'run.dry_run',
        'run.fixture_only',
        'run.live_enrichment',
        'run.eval_mode',
        'run.model_profile',
        'run.raw_model_output',
        'run.parsed_output',
        'run.created_at',
        'revision.prompt_key',
        'revision.version',
        'revision.status as prompt_status',
        'fixture.name as fixture_name',
        'fixture.object_type',
      ])
      .where('run.tenant_id', '=', tenantId)
      .orderBy('run.created_at', 'desc')
      .limit(Math.min(Math.max(Math.trunc(limit), 1), 100))
      .execute()
  }

  async runFixtureEval(input: {
    tenantId: string
    promptRevisionId: string
    fixtureId: string
    createdByUserId?: string | null
  }) {
    const [revision, fixture] = await Promise.all([
      this.db
        .selectFrom('prepared_metadata_prompt_revision')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.promptRevisionId)
        .executeTakeFirst(),
      this.db
        .selectFrom('prepared_metadata_prompt_fixture')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.fixtureId)
        .executeTakeFirst(),
    ])

    if (!revision) throw new Error('Prompt revision not found.')
    if (!fixture) throw new Error('Prompt fixture not found.')
    if (revision.runtime_key !== fixture.runtime_key) {
      throw new Error('Prompt revision and fixture runtime_key must match.')
    }

    validatePromptRevisionPayload({
      runtime_key: revision.runtime_key,
      prompt_key: revision.prompt_key,
      system_prompt_template: revision.system_prompt_template,
      user_prompt_template: revision.user_prompt_template,
      output_schema_version: revision.output_schema_version,
      model_profile: revision.model_profile,
      tool_scope_key: revision.tool_scope_key,
    })

    const result = this.runDryRuntime({
      revision,
      fixture,
    })
    const assertions = evaluateAssertions(result, fixture.expected_assertions)
    const tokenUsage = asRecord(result.token_usage)
    const row = await this.db
      .insertInto('prepared_metadata_prompt_eval_run')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        prompt_revision_id: revision.id,
        fixture_id: fixture.id,
        runtime_key: revision.runtime_key,
        result_json: jsonb(result),
        assertion_results: jsonb(assertions.assertionResults),
        passed: assertions.passed,
        token_usage_input:
          typeof tokenUsage.input === 'number' ? Math.max(Math.trunc(tokenUsage.input), 0) : 0,
        token_usage_output:
          typeof tokenUsage.output === 'number' ? Math.max(Math.trunc(tokenUsage.output), 0) : 0,
        cost_microcents:
          typeof result.cost_microcents === 'number'
            ? Math.max(Math.trunc(result.cost_microcents), 0)
            : 0,
        dry_run: true,
        fixture_only: true,
        live_enrichment: false,
        eval_mode: 'dry_fixture',
        model_profile: jsonb(asRecord(revision.model_profile)),
        raw_model_output: jsonb({}),
        parsed_output: jsonb(asRecord(result.metadata)),
        created_by_user_id: uuidOrNull(input.createdByUserId),
        created_at: now(),
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()

    return row
  }

  async runRealPrompt1FixtureEval(input: {
    tenantId: string
    userId: string
    promptRevisionId: string
    fixtureId: string
    createdByUserId?: string | null
    options?: RealFixtureEvalOptions
  }) {
    if (input.options?.approval !== 'RUN_REAL_FIXTURE_EVAL') {
      throw new Error(
        'Real Prompt 1 fixture eval requires approval="RUN_REAL_FIXTURE_EVAL". This path is fixture-only and does not enrich production objects.'
      )
    }

    const [revision, fixture] = await Promise.all([
      this.getRevision(input.tenantId, input.promptRevisionId),
      this.db
        .selectFrom('prepared_metadata_prompt_fixture')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.fixtureId)
        .executeTakeFirst(),
    ])

    if (!revision) throw new Error('Prompt revision not found.')
    if (!fixture) throw new Error('Prompt fixture not found.')
    if (revision.runtime_key !== PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY) {
      throw new Error('Real fixture eval is currently allowed only for Prompt 1 light gate.')
    }
    if (revision.runtime_key !== fixture.runtime_key) {
      throw new Error('Prompt revision and fixture runtime_key must match.')
    }

    validatePromptRevisionPayload({
      runtime_key: revision.runtime_key,
      prompt_key: revision.prompt_key,
      system_prompt_template: revision.system_prompt_template,
      user_prompt_template: revision.user_prompt_template,
      output_schema_version: revision.output_schema_version,
      model_profile: revision.model_profile,
      tool_scope_key: revision.tool_scope_key,
    })

    const scope = this.getToolScope(revision.tool_scope_key)
    if (scope.tools_count !== 0) {
      throw new Error('Prompt 1 real fixture eval must run with no tools.')
    }

    const selectedModelProfile = {
      ...asRecord(revision.model_profile),
      ...asRecord(input.options?.model_profile),
    }
    const runtime = await this.resolveRealFixtureModelRuntime(
      input.userId,
      input.tenantId,
      selectedModelProfile
    )
    const systemPrompt = renderPromptTemplate(
      revision.system_prompt_template,
      fixture.input_snapshot
    )
    const userPrompt = renderPromptTemplate(revision.user_prompt_template, fixture.input_snapshot)
    const modelResult = await this.runPrompt1Model({
      tenantId: input.tenantId,
      userId: input.userId,
      runtime,
      systemPrompt,
      userPrompt,
    })

    let parsedOutput: JsonRecord = {}
    let parseError: string | null = null
    try {
      parsedOutput = extractJsonObjectFromText(modelResult.content)
    } catch (error) {
      parseError = error instanceof Error ? error.message : 'Failed to parse model JSON output.'
    }

    const schemaValidation = parseError
      ? { valid: false, errors: [parseError] }
      : validatePrompt1Output(parsedOutput)
    const leakagePaths = [
      ...scanRawContentLeakage(fixture.input_snapshot),
      ...scanRawContentLeakage(parsedOutput),
    ]
    const usage: AIUsage = {
      prompt_tokens:
        typeof modelResult.usage?.prompt_tokens === 'number'
          ? Math.max(Math.trunc(modelResult.usage.prompt_tokens), 0)
          : estimateTokens({ systemPrompt, userPrompt }),
      completion_tokens:
        typeof modelResult.usage?.completion_tokens === 'number'
          ? Math.max(Math.trunc(modelResult.usage.completion_tokens), 0)
          : estimateTokens(modelResult.content),
      total_tokens:
        typeof modelResult.usage?.total_tokens === 'number'
          ? Math.max(Math.trunc(modelResult.usage.total_tokens), 0)
          : undefined,
    }
    usage.total_tokens =
      usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)
    const cost = calculateCostMicrocents({ usage, modelProfile: selectedModelProfile })
    const rawModelOutput = {
      provider: modelResult.provider ?? runtime.provider,
      model: runtime.model,
      content: modelResult.content,
      stop_reason: modelResult.stopReason ?? null,
      tool_calls: modelResult.toolCalls ?? [],
      usage,
    }
    const safeModelProfile = {
      source: runtime.source,
      provider: runtime.provider,
      provider_name: runtime.provider_name,
      model: runtime.model,
      maxTokens: runtime.maxTokens,
      ignored_models: runtime.ignored_models,
      requested_profile: selectedModelProfile,
      pricing_available: cost.pricing_available,
    }
    const result: JsonRecord = {
      runtime_key: revision.runtime_key,
      prompt_key: revision.prompt_key,
      prompt_version: revision.version,
      prompt_hash: revision.prompt_hash,
      output_schema_version: revision.output_schema_version,
      eval_mode: 'real_fixture_llm',
      dry_run: false,
      fixture_only: true,
      live_enrichment: false,
      live_llm_executed: true,
      input_hash: inputHash(fixture.input_snapshot),
      source_policy: {
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
        live_enrichment: false,
        fixture_only: true,
      },
      tool_scope: {
        tool_scope_key: revision.tool_scope_key,
        runtime_key: scope.runtime_key,
        tools_count: scope.tools_count,
        tools: scope.tools,
      },
      prompt_input_contract: {
        runtime_context: true,
        object_ref: true,
        deterministic_metadata: true,
        prepared_projection: true,
        safe_source_preview_only: true,
        recipe_questions: true,
        full_raw_bodies_included: false,
        full_note_body_included: false,
        full_task_description_included: false,
        full_file_text_included: false,
        tools_available: false,
      },
      model_profile: safeModelProfile,
      raw_model_output: rawModelOutput,
      parsed_output: parsedOutput,
      metadata: parsedOutput,
      schema_validation: schemaValidation,
      leakage_check: {
        safe: leakagePaths.length === 0,
        leaked_paths: leakagePaths,
      },
      execution_guard: {
        live_llm_executed: true,
        fixture_only: true,
        live_enrichment: false,
        tool_calls_made: modelResult.toolCalls?.length ?? 0,
        object_ref_updated: false,
        prepared_object_metadata_updated: false,
        object_enrichment_jobs_enqueued: false,
        relation_candidates_written: false,
        memory_candidates_written: false,
        reply_drafted: false,
        tasks_created: false,
        mutations_performed: false,
      },
      token_usage: {
        input: usage.prompt_tokens ?? 0,
        output: usage.completion_tokens ?? 0,
        total: usage.total_tokens ?? 0,
        estimated: !modelResult.usage,
      },
      cost_microcents: cost.cost_microcents,
      cost_estimated: cost.cost_estimated,
      recommended_next_tool_calls: [],
    }

    const baseAssertions = evaluateAssertions(result, fixture.expected_assertions)
    const realAssertions = evaluateRealPrompt1Assertions(result, fixture as JsonRecord)
    const assertionResults = [...baseAssertions.assertionResults, ...realAssertions]
    const passed = assertionResults.every((item) => item.passed)

    return this.db
      .insertInto('prepared_metadata_prompt_eval_run')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        prompt_revision_id: revision.id,
        fixture_id: fixture.id,
        runtime_key: revision.runtime_key,
        result_json: jsonb(result),
        assertion_results: jsonb(assertionResults),
        passed,
        token_usage_input: usage.prompt_tokens ?? 0,
        token_usage_output: usage.completion_tokens ?? 0,
        cost_microcents: cost.cost_microcents,
        dry_run: false,
        fixture_only: true,
        live_enrichment: false,
        eval_mode: 'real_fixture_llm',
        model_profile: jsonb(safeModelProfile),
        raw_model_output: jsonb(rawModelOutput),
        parsed_output: jsonb(parsedOutput),
        created_by_user_id: uuidOrNull(input.createdByUserId),
        created_at: now(),
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  getToolScope(toolScopeKey: string) {
    const scope = PREPARED_METADATA_TOOL_SCOPES[toolScopeKey]
    if (!scope) throw new Error(`Unknown tool_scope_key: ${toolScopeKey}`)
    return {
      ...scope,
      tools_count: scope.tools.length,
    }
  }

  private async resolveRealFixtureModelRuntime(
    userId: string,
    tenantId: string,
    modelProfile: JsonRecord
  ) {
    const modelOverride = readModelOverride(modelProfile)
    const maxTokens = readMaxTokens(modelProfile) ?? undefined

    // Preserve the injectable legacy port for isolated tests; production always
    // resolves the named workload through the persistent rollout controller.
    if (this.deps.modelRuntimeResolver) {
      if (modelOverride) {
        return this.deps.modelRuntimeResolver.resolveCredentialForModel({
          userId,
          tenantId,
          model: modelOverride,
          maxTokens,
        })
      }
      return this.deps.modelRuntimeResolver.resolveRuntime({
        userId,
        tenantId,
        maxTokens,
        allowEnvironmentFallback: false,
      })
    }

    const { execution } = await new PersistentAIWorkloadResolver(this.db).resolve({
      workload: 'prepared_metadata.prompt_runtime',
      userId,
      tenantId,
      overrideModel: modelOverride,
      overrideSource: modelOverride ? 'operation_override' : undefined,
      maxTokens,
      allowEnvironmentFallback: false,
    })
    return execution
  }

  private async runPrompt1Model(input: Prompt1ModelRunnerInput): Promise<Prompt1ModelRunnerResult> {
    if (this.deps.prompt1ModelRunner) {
      return this.deps.prompt1ModelRunner(input)
    }

    const ai = createAIService({
      tenantId: input.tenantId,
      actorUserId: input.userId,
      workload: 'prepared_metadata.prompt_runtime',
      runtimeKey: 'prepared_metadata.prompt_runtime',
      lane: 'prepared-metadata',
      resolvedProvider: input.runtime.provider_name,
      credentialId: input.runtime.credentialId,
      provider: input.runtime.provider,
      model: input.runtime.model,
      apiKey: input.runtime.apiKey,
      baseURL: input.runtime.baseURL || undefined,
      maxTokens: input.runtime.maxTokens ?? undefined,
      thinking: input.runtime.thinking,
    })
    const turn = await ai.chatCompletionWithTools({
      systemPrompt: input.systemPrompt,
      messages: [{ role: 'user', content: input.userPrompt }],
      tools: [],
    })

    return {
      content: turn.content,
      usage: turn.usage,
      provider: turn.provider,
      stopReason: turn.stopReason,
      toolCalls: turn.toolCalls,
    }
  }

  private async findRevisionByPromptHash(
    tenantId: string,
    runtimeKey: PreparedMetadataPromptRuntimeKey,
    promptKey: string,
    hash: string,
    executor: Kysely<Database> | Transaction<Database> = this.db
  ) {
    return executor
      .selectFrom('prepared_metadata_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', runtimeKey)
      .where('prompt_key', '=', promptKey)
      .where('prompt_hash', '=', hash)
      .orderBy('version', 'desc')
      .executeTakeFirst()
  }

  private async lockPromptRevisionScope(
    executor: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    runtimeKey: PreparedMetadataPromptRuntimeKey,
    promptKey: string
  ) {
    await sql`
      select pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`${runtimeKey}:${promptKey}`}))
    `.execute(executor)
  }

  private async lockPromptFixtureTenantScope(
    executor: Kysely<Database> | Transaction<Database>,
    tenantId: string
  ) {
    await sql`
      select pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('prepared_metadata_prompt_fixture'))
    `.execute(executor)
  }

  private async dedupeFixturesWithExecutor(
    tenantId: string,
    executor: Kysely<Database> | Transaction<Database>
  ): Promise<{
    duplicate_groups: number
    repointed_eval_runs: number
    deleted_fixtures: number
  }> {
    const duplicateStats = await sql<{
      duplicate_groups: number | string | null
      duplicate_fixtures: number | string | null
    }>`
      WITH grouped AS (
        SELECT COUNT(*)::integer AS fixture_count
        FROM prepared_metadata_prompt_fixture
        WHERE tenant_id = ${tenantId}::uuid
        GROUP BY tenant_id, runtime_key, recipe_key
        HAVING COUNT(*) > 1
      )
      SELECT
        COUNT(*)::integer AS duplicate_groups,
        COALESCE(SUM(fixture_count - 1), 0)::integer AS duplicate_fixtures
      FROM grouped
    `.execute(executor)

    const repointed = await sql<{ count: number | string }>`
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY tenant_id, runtime_key, recipe_key
            ORDER BY updated_at DESC, created_at DESC, id DESC
          ) AS rn,
          FIRST_VALUE(id) OVER (
            PARTITION BY tenant_id, runtime_key, recipe_key
            ORDER BY updated_at DESC, created_at DESC, id DESC
          ) AS keep_id
        FROM prepared_metadata_prompt_fixture
        WHERE tenant_id = ${tenantId}::uuid
      ),
      dupes AS (
        SELECT id, keep_id
        FROM ranked
        WHERE rn > 1
      ),
      updated AS (
        UPDATE prepared_metadata_prompt_eval_run run
        SET fixture_id = dupes.keep_id
        FROM dupes
        WHERE run.fixture_id = dupes.id
        RETURNING run.id
      )
      SELECT COUNT(*)::integer AS count
      FROM updated
    `.execute(executor)

    const deleted = await sql<{ count: number | string }>`
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY tenant_id, runtime_key, recipe_key
            ORDER BY updated_at DESC, created_at DESC, id DESC
          ) AS rn
        FROM prepared_metadata_prompt_fixture
        WHERE tenant_id = ${tenantId}::uuid
      ),
      deleted AS (
        DELETE FROM prepared_metadata_prompt_fixture fixture
        USING ranked
        WHERE fixture.id = ranked.id
          AND ranked.rn > 1
        RETURNING fixture.id
      )
      SELECT COUNT(*)::integer AS count
      FROM deleted
    `.execute(executor)

    const stats = duplicateStats.rows[0]
    return {
      duplicate_groups: Number(stats?.duplicate_groups ?? 0),
      repointed_eval_runs: Number(repointed.rows[0]?.count ?? 0),
      deleted_fixtures: Number(deleted.rows[0]?.count ?? stats?.duplicate_fixtures ?? 0),
    }
  }

  private async ensureDefaultDraft(
    tenantId: string,
    runtimeKey: PreparedMetadataPromptRuntimeKey,
    createdByUserId: string | null
  ) {
    const defaults = defaultPromptForRuntime(runtimeKey)
    const defaultPayload = {
      runtime_key: runtimeKey,
      prompt_key: defaults.prompt_key,
      system_prompt_template: defaults.system_prompt_template,
      user_prompt_template: defaults.user_prompt_template,
      output_schema_version: defaults.output_schema_version,
      model_profile: defaults.model_profile,
      tool_scope_key: defaults.tool_scope_key,
    }
    const defaultHash = promptHash(defaultPayload)
    const exists = await this.db
      .selectFrom('prepared_metadata_prompt_revision')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', runtimeKey)
      .where('prompt_key', '=', defaults.prompt_key)
      .where('prompt_hash', '=', defaultHash)
      .executeTakeFirst()

    if (exists) return
    await this.createDraft(
      tenantId,
      {
        runtime_key: runtimeKey,
        ...defaults,
        created_by_user_id: createdByUserId,
      },
      { dedupeByPromptHash: true }
    )
  }

  private async ensureDefaultFixture(
    tenantId: string,
    runtimeKey: PreparedMetadataPromptRuntimeKey,
    createdByUserId: string | null
  ) {
    for (const defaults of defaultFixturesForRuntime(runtimeKey)) {
      const existing = await this.db
        .selectFrom('prepared_metadata_prompt_fixture')
        .select(['id', 'name', 'object_type', 'input_snapshot', 'expected_assertions'])
        .where('tenant_id', '=', tenantId)
        .where('runtime_key', '=', runtimeKey)
        .where('recipe_key', '=', defaults.recipe_key)
        .orderBy('updated_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst()

      if (existing) {
        const currentHash = inputHash({
          name: existing.name,
          object_type: existing.object_type,
          input_snapshot: existing.input_snapshot,
          expected_assertions: existing.expected_assertions,
        })
        const defaultsHash = inputHash({
          name: defaults.name,
          object_type: defaults.object_type,
          input_snapshot: defaults.input_snapshot,
          expected_assertions: defaults.expected_assertions,
        })
        if (currentHash === defaultsHash) continue

        await this.db
          .updateTable('prepared_metadata_prompt_fixture')
          .set({
            name: defaults.name,
            object_type: defaults.object_type,
            input_snapshot: jsonb(asRecord(defaults.input_snapshot)),
            expected_assertions: jsonb(asRecord(defaults.expected_assertions)),
            updated_at: now(),
          } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', existing.id)
          .execute()
        continue
      }

      await this.createFixture(tenantId, {
        runtime_key: runtimeKey,
        ...defaults,
        created_by_user_id: createdByUserId,
      })
    }
  }

  private runDryRuntime(input: { revision: any; fixture: any }): JsonRecord {
    const { revision, fixture } = input
    const scope = this.getToolScope(revision.tool_scope_key)
    const promptInput = {
      system_prompt_template: revision.system_prompt_template,
      user_prompt_template: revision.user_prompt_template,
      input_snapshot: fixture.input_snapshot,
    }
    const base = {
      runtime_key: revision.runtime_key,
      prompt_key: revision.prompt_key,
      prompt_version: revision.version,
      prompt_hash: revision.prompt_hash,
      output_schema_version: revision.output_schema_version,
      dry_run: true,
      fixture_only: true,
      live_enrichment: false,
      eval_mode: 'dry_fixture',
      live_llm_executed: false,
      input_hash: inputHash(fixture.input_snapshot),
      source_policy: {
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      },
      tool_scope: {
        tool_scope_key: revision.tool_scope_key,
        runtime_key: scope.runtime_key,
        tools_count: scope.tools_count,
        tools: scope.tools,
      },
      token_usage: {
        input: estimateTokens(promptInput),
        output: 0,
        estimated: true,
      },
      cost_microcents: 0,
      cost_estimated: true,
    }

    if (revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY) {
      const fixturePolicy = asRecord(fixture.input_snapshot?.fixture_policy)
      const metadata = {
        schema_version: 'prepared_metadata_light_gate_v1',
        runtime_key: revision.runtime_key,
        recipe_key: fixture.recipe_key,
        object_type: fixture.object_type,
        prompt_1_allowed: fixturePolicy.prompt_1_allowed === true,
        gate_decision:
          typeof fixturePolicy.expected_gate_decision === 'string'
            ? fixturePolicy.expected_gate_decision
            : 'unknown_needs_review',
        routing_decision:
          typeof fixturePolicy.expected_routing_decision === 'string'
            ? fixturePolicy.expected_routing_decision
            : 'full_agentic_enrichment_required',
        routing_reason: stringArray(fixturePolicy.routing_reasons)[0] || 'Fixture policy routing.',
        full_enrichment_eligible: fixturePolicy.full_enrichment_eligible === true,
        confidence_score:
          typeof fixturePolicy.confidence_score === 'number'
            ? Math.min(Math.max(fixturePolicy.confidence_score, 0), 1)
            : 0,
        missing_facts: stringArray(fixturePolicy.missing_facts),
        unknowns: stringArray(fixturePolicy.unknowns),
        routing_reasons: stringArray(fixturePolicy.routing_reasons),
        safety_flags: stringArray(fixturePolicy.safety_flags),
        next_action:
          typeof fixturePolicy.next_action === 'string'
            ? fixturePolicy.next_action
            : 'manual_review',
        output_language:
          typeof fixturePolicy.expected_output_language === 'string'
            ? fixturePolicy.expected_output_language
            : 'en',
        answerability: {
          safe_to_answer_from_metadata:
            fixture.input_snapshot?.prepared_projection?.safe_to_answer_from_metadata === true,
          detail_required: fixture.input_snapshot?.prepared_projection?.detail_required !== false,
          raw_source_required:
            fixture.input_snapshot?.prepared_projection?.raw_source_required === true,
        },
      }
      const schemaValidation = validatePrompt1Output(metadata)
      const leakagePaths = [
        ...scanRawContentLeakage(fixture.input_snapshot),
        ...scanRawContentLeakage(metadata),
      ]
      const result = {
        ...base,
        prompt_input_contract: {
          runtime_context: true,
          object_ref: true,
          deterministic_metadata: true,
          prepared_projection: true,
          safe_source_preview_only: true,
          recipe_questions: true,
          full_raw_bodies_included: false,
          full_note_body_included: false,
          full_task_description_included: false,
          full_file_text_included: false,
          tools_available: false,
        },
        schema_validation: schemaValidation,
        leakage_check: {
          safe: leakagePaths.length === 0,
          leaked_paths: leakagePaths,
        },
        execution_guard: {
          live_llm_executed: false,
          tool_calls_made: 0,
          relation_candidates_written: false,
          memory_candidates_written: false,
          reply_drafted: false,
          tasks_created: false,
          mutations_performed: false,
        },
        metadata,
        recommended_next_tool_calls: [],
      }
      return {
        ...result,
        token_usage: {
          ...result.token_usage,
          output: estimateTokens(result),
        },
      }
    }

    const result = {
      ...base,
      metadata: {
        runtime_key: revision.runtime_key,
        recipe_key: fixture.recipe_key,
        object_type: fixture.object_type,
        enrichment_level: 'agentic',
        processing_status: 'dry_run',
        full_enrichment_completed: false,
        live_llm_executed: false,
        safe_to_answer_from_metadata: false,
        detail_required: true,
        raw_source_required: true,
        blocking_unknowns: ['live_agentic_enrichment_not_executed'],
      },
      recommended_next_tool_calls: [],
    }
    return {
      ...result,
      token_usage: {
        ...result.token_usage,
        output: estimateTokens(result),
      },
    }
  }
}

export const preparedMetadataPromptRuntimeService = new PreparedMetadataPromptRuntimeService()
