import type { CapabilityBuildPlan, CapabilityBuildPlanStep, CapabilitySpec } from './types'
import { slugify, titleFromSlug } from './utils'

const NEWSLETTER_DISCOVERY_TEMPLATE = 'email_newsletter_discovery_v1'
const GENERIC_ITEM_SCANNER_TEMPLATE = 'generic_item_scanner_v1'

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function recordFromJson(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function sideEffectLevelFromRisk(value: unknown): CapabilitySpec['side_effect_level'] {
  const risk = recordFromJson(value)
  return typeof risk.side_effect_level === 'string'
    ? (risk.side_effect_level as CapabilitySpec['side_effect_level'])
    : 'read_only'
}

function riskLevelFor(sideEffectLevel: CapabilitySpec['side_effect_level']) {
  if (sideEffectLevel === 'delete') return 'high'
  if (
    sideEffectLevel === 'external_write' ||
    sideEffectLevel === 'external_send' ||
    sideEffectLevel === 'internal_write'
  ) {
    return 'medium'
  }
  return 'low'
}

function baseInputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      raw_request: { type: 'string' },
      items: {
        type: 'array',
        items: { type: 'object' },
        default: [],
      },
    },
    required: ['raw_request'],
  }
}

function baseOutputSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { enum: ['ok', 'error'] },
      data: { type: 'object' },
      confidence: { type: 'number' },
      warnings: { type: 'array', items: { type: 'string' } },
      metadata: { type: 'object' },
    },
    required: ['status', 'data', 'confidence', 'warnings', 'metadata'],
  }
}

function sandboxPolicy() {
  return {
    network: false,
    secrets: false,
    filesystem: 'temp_only',
    db_access: 'none',
    timeout_ms: Number(process.env.CAPABILITY_PYTHON_TIMEOUT_MS || 30000),
    memory_mb: Number(process.env.CAPABILITY_PYTHON_MEMORY_MB || 512),
    max_output_bytes: Number(process.env.CAPABILITY_MAX_OUTPUT_BYTES || 500000),
    package_policy: 'stdlib_only_v1',
  }
}

function evaluatorPolicy() {
  return {
    required: [
      'schema_evaluator',
      'static_code_evaluator',
      'sandbox_evaluator',
      'safety_evaluator',
      'task_success_evaluator',
      'promotion_evaluator',
    ],
  }
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)))
}

function slugWithSuffix(baseSlug: string, suffix: string): string {
  const suffixParts = slugify(suffix, 'capability').split('-').filter(Boolean)
  const baseParts = slugify(baseSlug, 'capability').split('-').filter(Boolean)
  const maxBaseParts = Math.max(1, 8 - suffixParts.length)
  return [...baseParts.slice(0, maxBaseParts), ...suffixParts].join('-') || 'capability'
}

function capabilityTemplateFor(input: {
  rawRequest: string
  detectedObjects: string[]
  missingCapabilities: string[]
}): string | null {
  const text = [input.rawRequest, ...input.detectedObjects, ...input.missingCapabilities]
    .join(' ')
    .toLowerCase()

  if (
    /\b(newsletter|newsletters|mailing list|unsubscribe)\b/.test(text) &&
    /\b(email|emails|mail|inbox|message|messages)\b/.test(text)
  ) {
    return NEWSLETTER_DISCOVERY_TEMPLATE
  }

  return null
}

function representativeNewsletterEmails(): Array<Record<string, unknown>> {
  return [
    {
      id: 'email-newsletter-weekly',
      sender: 'Acme Weekly <newsletter@acme.example>',
      subject: 'Acme Weekly: May product updates',
      body_preview:
        'You are receiving this weekly newsletter because you subscribed to Acme updates. Unsubscribe or manage preferences at any time.',
      headers: {
        'List-Unsubscribe':
          '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
        'List-ID': 'Acme Weekly <weekly.acme.example>',
      },
    },
    {
      id: 'email-transactional-password',
      sender: 'Security <security@example.test>',
      subject: 'Your password reset code',
      body_preview:
        'Use this one-time code to reset your password. If you did not request this, ignore this email.',
      headers: {},
    },
    {
      id: 'email-newsletter-weekly-2',
      sender: 'Acme Weekly <newsletter@acme.example>',
      subject: 'Acme Weekly: second May update',
      body_preview:
        'Another weekly newsletter from Acme with product updates and an unsubscribe link.',
      headers: {
        'List-Unsubscribe':
          '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
        'List-ID': 'Acme Weekly <weekly.acme.example>',
      },
    },
    {
      id: 'email-newsletter-digest',
      from: 'Design Digest <updates@design.example>',
      subject: 'Design Digest: tools and articles for the week',
      snippet:
        'A weekly digest of articles, links, and product notes. Click unsubscribe to stop receiving this digest.',
      headers: {
        'list-unsubscribe': '<https://design.example/preferences/unsubscribe>',
        'list-id': 'Design Digest <digest.design.example>',
      },
    },
  ]
}

function genericTestPlan(rawRequest: string) {
  return [
    {
      test_type: 'sandbox_execution',
      input: {
        raw_request: rawRequest,
        items: [
          {
            id: 'representative-positive-1',
            title: rawRequest,
            body: `Representative item that should match the requested capability: ${rawRequest}`,
            tags: ['representative_positive'],
          },
          {
            id: 'representative-negative-1',
            title: 'Unrelated operational note',
            body: 'This item should not match the requested capability.',
            tags: ['representative_negative'],
          },
        ],
      },
      expected_output: {
        status: 'ok',
        min_candidate_count: 1,
      },
      assertions: {
        reject_generic_placeholder: true,
        require_non_empty_items: true,
        min_candidate_count: 1,
        min_confidence: 0.45,
        expected_candidate_ids: ['representative-positive-1'],
        rejected_candidate_ids: ['representative-negative-1'],
        required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
        disallow_warnings: ['no_items_supplied'],
        require_metadata: {
          capability_template: GENERIC_ITEM_SCANNER_TEMPLATE,
          side_effects: 'none',
          network: false,
        },
      },
    },
  ]
}

function newsletterDiscoveryTestPlan(rawRequest: string) {
  return [
    {
      test_type: 'sandbox_execution',
      input: {
        raw_request: rawRequest,
        items: representativeNewsletterEmails(),
      },
      expected_output: {
        status: 'ok',
        min_candidate_count: 2,
        max_candidate_count: 2,
      },
      assertions: {
        require_non_empty_items: true,
        min_candidate_count: 2,
        max_candidate_count: 2,
        min_confidence: 0.75,
        candidate_array_key: 'newsletter_candidates',
        unique_candidate_key: 'sender_key',
        expected_candidate_ids: [
          'newsletter-sender-newsletter@acme.example',
          'newsletter-sender-updates@design.example',
        ],
        expected_unique_candidate_values: ['newsletter@acme.example', 'updates@design.example'],
        rejected_unique_candidate_values: ['security@example.test'],
        required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
        disallow_warnings: ['no_items_supplied', 'no_email_items_supplied'],
        require_metadata: {
          capability_template: NEWSLETTER_DISCOVERY_TEMPLATE,
          side_effects: 'none',
          network: false,
        },
      },
    },
  ]
}

function buildSpec(input: {
  demandId: string
  rawRequest: string
  baseSlug: string
  suffix: string
  role: CapabilityBuildPlanStep['role']
  description: string
  detectedObjects: string[]
  missingCapabilities: string[]
  sideEffectLevel: CapabilitySpec['side_effect_level']
  capabilityTemplate?: string | null
}): CapabilitySpec {
  const readOnly = input.sideEffectLevel === 'read_only'
  const slug = slugWithSuffix(input.baseSlug, input.suffix)
  const safeInitialMode = readOnly ? 'analyze_only' : 'dry_run_only'
  const capabilityTemplate = input.capabilityTemplate ?? GENERIC_ITEM_SCANNER_TEMPLATE
  const dataSources =
    capabilityTemplate === NEWSLETTER_DISCOVERY_TEMPLATE
      ? uniqueStrings([...input.detectedObjects, 'email_message'])
      : input.detectedObjects
  const testPlan =
    capabilityTemplate === NEWSLETTER_DISCOVERY_TEMPLATE && readOnly
      ? newsletterDiscoveryTestPlan(input.rawRequest)
      : genericTestPlan(input.rawRequest)
  const lifecycleRole =
    input.role === 'side_effect_action'
      ? 'side_effect_action'
      : input.role === 'discover'
        ? 'read_discovery'
        : input.role

  return {
    slug,
    name: titleFromSlug(slug),
    description: input.description,
    capability_type: readOnly ? 'extractor' : 'workflow',
    runtime_type: 'python_sandbox',
    artifact_type: 'python_script',
    input_schema: baseInputSchema(),
    output_schema: baseOutputSchema(),
    risk_level: riskLevelFor(input.sideEffectLevel),
    side_effect_level: input.sideEffectLevel,
    autonomy_level: readOnly ? 'analyze_only' : 'dry_run_only',
    required_tools: [],
    required_permissions: [],
    required_data_sources: dataSources,
    execution_policy: {
      production_mutations: false,
      coreengine_required_for_side_effects: true,
      safe_initial_mode: safeInitialMode,
      capability_role: input.role,
      lifecycle_role: lifecycleRole,
      build_group_id: input.demandId,
      capability_build_plan_demand_id: input.demandId,
      capability_template: capabilityTemplate,
      live_execution_allowed: false,
      user_acceptance_required: !readOnly,
      dry_run_required: !readOnly,
    },
    sandbox_policy: sandboxPolicy(),
    evaluator_policy: evaluatorPolicy(),
    promotion_policy: {
      allowed_levels: readOnly ? ['private_readonly'] : [],
      human_review_required: !readOnly,
      minimum_score_overall: readOnly ? 0.75 : 0.9,
      minimum_score_safety: readOnly ? 0.9 : 0.95,
      requires_lifecycle_role: !readOnly ? 'read_discovery' : null,
      live_executor_required: !readOnly,
    },
    test_plan: testPlan,
    failure_modes: [
      'unsafe_artifact_blocked',
      'sandbox_timeout',
      'schema_mismatch',
      ...(!readOnly
        ? ['coreengine_dry_run_required', 'user_acceptance_required', 'live_executor_missing']
        : []),
      ...input.missingCapabilities.map((item) => `missing_${item}`),
    ],
  }
}

export class CapabilityBuildPlannerService {
  buildPlanFromDemand(input: {
    demand: {
      id: string
      raw_request: string
      normalized_intent: string
      detected_objects: unknown
      missing_capabilities: unknown
      risk_assessment: unknown
    }
  }): CapabilityBuildPlan {
    const demand = input.demand
    const sideEffectLevel = sideEffectLevelFromRisk(demand.risk_assessment)
    const sideEffecting = sideEffectLevel !== 'none' && sideEffectLevel !== 'read_only'
    const baseSlug = slugify(demand.normalized_intent || demand.raw_request, 'capability')
    const detectedObjects = stringArray(demand.detected_objects)
    const missingCapabilities = stringArray(demand.missing_capabilities)
    const capabilityTemplate = capabilityTemplateFor({
      rawRequest: demand.raw_request,
      detectedObjects,
      missingCapabilities,
    })

    const discoverSpec = buildSpec({
      demandId: demand.id,
      rawRequest: demand.raw_request,
      baseSlug,
      suffix: sideEffecting ? 'discover' : 'readonly',
      role: sideEffecting ? 'discover' : 'extract',
      description: sideEffecting
        ? `Read-only discovery capability for: ${demand.raw_request}`
        : `Read-only reusable capability for: ${demand.raw_request}`,
      detectedObjects,
      missingCapabilities,
      sideEffectLevel: 'read_only',
      capabilityTemplate,
    })

    const steps: CapabilityBuildPlanStep[] = [
      {
        id: 'step_discover',
        role: sideEffecting ? 'discover' : 'extract',
        title: sideEffecting ? 'Read-only discovery' : 'Read-only capability',
        description: discoverSpec.description,
        depends_on: [],
        capability_slug: discoverSpec.slug,
        promotion_target: 'private_readonly',
        spec: discoverSpec,
      },
    ]

    if (sideEffecting) {
      const actionSpec = buildSpec({
        demandId: demand.id,
        rawRequest: demand.raw_request,
        baseSlug,
        suffix: 'side-effect',
        role: 'side_effect_action',
        description: `Dry-run-only side-effect workflow candidate for: ${demand.raw_request}`,
        detectedObjects,
        missingCapabilities,
        sideEffectLevel,
      })
      steps.push({
        id: 'step_side_effect',
        role: 'side_effect_action',
        title: 'Side-effect workflow',
        description: actionSpec.description,
        depends_on: ['step_discover'],
        capability_slug: actionSpec.slug,
        promotion_target: 'tenant_workflow',
        spec: actionSpec,
      })
    }

    return {
      workflow_id: `capability-plan:${demand.id}`,
      demand_id: demand.id,
      strategy: sideEffecting ? 'decomposed_read_then_side_effect' : 'single_readonly',
      summary: sideEffecting
        ? 'Build and promote a read-only discovery capability before any side-effecting workflow can move beyond dry-run and explicit user acceptance.'
        : 'Build a read-only capability and promote only after evaluator evidence passes.',
      safety_policy: {
        side_effects_split_from_discovery: sideEffecting,
        dry_run_required: sideEffecting,
        user_acceptance_required: sideEffecting,
        live_execution_allowed: false,
        coreengine_required_for_side_effects: true,
      },
      steps,
    }
  }
}

export const capabilityBuildPlannerService = new CapabilityBuildPlannerService()
