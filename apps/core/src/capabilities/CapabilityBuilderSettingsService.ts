import crypto from 'crypto'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import type { CapabilityBuildPlanStepRole, CapabilitySideEffectLevel } from './types'
import { jsonb } from './utils'

export type CapabilityBuilderSettingStatus = 'draft' | 'active' | 'archived'
export type CapabilityBuilderFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'json'
  | 'select'

export interface CapabilityBuilderPromptConfig {
  id: string
  label: string
  system_template: string
  user_template: string
  variables: string[]
  output_schema_json: Record<string, unknown>
}

export interface CapabilityBuilderFieldConfig {
  key: string
  label: string
  type: CapabilityBuilderFieldType
  required: boolean
  default_value: unknown
  help_text: string
  options?: string[]
}

export interface CapabilityBuilderLoopConfig {
  id: string
  label: string
  max_attempts: number
  sleep_ms: number
  fields: CapabilityBuilderFieldConfig[]
  quality_gates: string[]
  required_evidence: string[]
  prompts: CapabilityBuilderPromptConfig[]
}

export interface CapabilityBuilderStepConfig {
  id: string
  enabled: boolean
  role: CapabilityBuildPlanStepRole
  title: string
  objective: string
  loops: CapabilityBuilderLoopConfig[]
}

export interface CapabilityBuilderConfig {
  version: '2026-05-14.v1'
  steps: CapabilityBuilderStepConfig[]
}

export interface CapabilityBuilderSetting {
  id: string
  tenant_id: string
  name: string
  description: string | null
  status: CapabilityBuilderSettingStatus
  is_builtin_default: boolean
  config_json: CapabilityBuilderConfig
  config_hash: string
  created_by_user_id: string | null
  activated_at: string | null
  created_at: string
  updated_at: string
}

export interface CapabilityBuilderState {
  settings: CapabilityBuilderSetting[]
  active_setting: CapabilityBuilderSetting | null
  empty_config: CapabilityBuilderConfig
  default_setting: CapabilityBuilderSetting | null
}

export interface CapabilityBuilderAttemptControls {
  maxAttempts?: number
  sleepMs?: number
  matched_step_id?: string
  matched_loop_id?: string
}

const CONFIG_VERSION: CapabilityBuilderConfig['version'] = '2026-05-14.v1'
const VALID_ROLES: CapabilityBuildPlanStepRole[] = [
  'discover',
  'classify',
  'extract',
  'dry_run_preview',
  'side_effect_action',
  'verify',
]
const VALID_FIELD_TYPES: CapabilityBuilderFieldType[] = [
  'text',
  'textarea',
  'number',
  'boolean',
  'json',
  'select',
]

function emptyConfig(): CapabilityBuilderConfig {
  return {
    version: CONFIG_VERSION,
    steps: [],
  }
}

function defaultConfig(): CapabilityBuilderConfig {
  return {
    version: CONFIG_VERSION,
    steps: [
      {
        id: 'observe-demand',
        enabled: true,
        role: 'discover',
        title: 'Observe Demand',
        objective:
          'Classify the user demand, identify missing capabilities, detect side effects, and preserve the raw request.',
        loops: [
          {
            id: 'demand-classification',
            label: 'Demand classification loop',
            max_attempts: 8,
            sleep_ms: 0,
            fields: [
              {
                key: 'raw_request',
                label: 'Raw request',
                type: 'textarea',
                required: true,
                default_value: '',
                help_text: 'Original user demand that triggered the capability build.',
              },
              {
                key: 'risk_profile',
                label: 'Risk profile',
                type: 'json',
                required: true,
                default_value: {},
                help_text: 'Detected side effects, safety mode, and verification needs.',
              },
            ],
            quality_gates: [
              'raw_request_preserved',
              'side_effect_level_identified',
              'safe_initial_mode_selected',
            ],
            required_evidence: ['capability_demand_row', 'risk_assessment'],
            prompts: [
              {
                id: 'classify-demand',
                label: 'Classify missing capability',
                system_template:
                  'You are SARA Capability Builder. Classify demand before implementation. Prefer safe read-only decomposition.',
                user_template:
                  'Demand: {{raw_request}}\nReturn domain, objects, side effects, missing capability, and safe initial mode.',
                variables: ['raw_request'],
                output_schema_json: {
                  type: 'object',
                  required: ['domain', 'side_effect_level', 'safe_initial_mode'],
                },
              },
            ],
          },
        ],
      },
      {
        id: 'plan-capability',
        enabled: true,
        role: 'extract',
        title: 'Plan Capability + Data Plan',
        objective:
          'Create a schema-first capability spec, tenant-scoped data plan, dedupe strategy, and evaluator plan before artifact generation.',
        loops: [
          {
            id: 'spec-and-data-plan',
            label: 'Spec and data-plan loop',
            max_attempts: 8,
            sleep_ms: 0,
            fields: [
              {
                key: 'input_schema',
                label: 'Input schema',
                type: 'json',
                required: true,
                default_value: {},
                help_text: 'JSON schema for generated capability input.',
              },
              {
                key: 'output_schema',
                label: 'Output schema',
                type: 'json',
                required: true,
                default_value: {},
                help_text: 'JSON schema for generated capability output.',
              },
              {
                key: 'data_plan',
                label: 'Data plan',
                type: 'json',
                required: true,
                default_value: {},
                help_text: 'Tenant-scoped data source, signals, coverage, and dedupe policy.',
              },
            ],
            quality_gates: [
              'schema_first',
              'tenant_scoped_data_plan',
              'dedupe_key_defined',
              'promotion_requires_real_evidence',
            ],
            required_evidence: ['capability_version', 'data_plan', 'retrieval_policy'],
            prompts: [
              {
                id: 'write-spec',
                label: 'Write structured capability spec',
                system_template:
                  'Create structured capability specs only. Do not generate artifacts before policy and schema are clear.',
                user_template:
                  'Demand: {{raw_request}}\nBuild JSON spec with runtime, artifact type, schemas, data plan, evaluators, and failure modes.',
                variables: ['raw_request'],
                output_schema_json: { type: 'object', required: ['spec', 'data_plan'] },
              },
            ],
          },
        ],
      },
      {
        id: 'build-test-improve',
        enabled: true,
        role: 'verify',
        title: 'Build / Improve / Test',
        objective:
          'Generate artifact attempts, run static analysis, sandbox tests, real-data evidence, and repeat until evaluator gates pass or the attempt cap is reached.',
        loops: [
          {
            id: 'attempt-loop',
            label: 'Attempt loop',
            max_attempts: 8,
            sleep_ms: 0,
            fields: [
              {
                key: 'attempt_feedback',
                label: 'Attempt feedback',
                type: 'json',
                required: false,
                default_value: {},
                help_text: 'Evaluator issues and required changes from previous attempts.',
              },
            ],
            quality_gates: [
              'static_analysis_passed',
              'sandbox_passed',
              'real_data_evidence_passed',
              'no_fixture_only_promotion',
            ],
            required_evidence: [
              'capability_artifact',
              'capability_tests',
              'capability_evaluations',
            ],
            prompts: [
              {
                id: 'repair-artifact',
                label: 'Improve generated artifact',
                system_template:
                  'Repair only the failing capability artifact. Preserve safety, schema, and tenant-scoped evidence requirements.',
                user_template:
                  'Previous issues: {{attempt_feedback}}\nReturn a corrected artifact plan and implementation notes.',
                variables: ['attempt_feedback'],
                output_schema_json: { type: 'object', required: ['changes', 'expected_evidence'] },
              },
            ],
          },
        ],
      },
      {
        id: 'qualify-promote',
        enabled: true,
        role: 'verify',
        title: 'Evaluate / Qualify / Promotion Proposal',
        objective:
          'Summarize evaluator evidence, block unsafe promotion, and propose only the next allowed lifecycle action.',
        loops: [
          {
            id: 'qualification-loop',
            label: 'Qualification loop',
            max_attempts: 8,
            sleep_ms: 0,
            fields: [
              {
                key: 'evaluator_summary',
                label: 'Evaluator summary',
                type: 'json',
                required: true,
                default_value: {},
                help_text:
                  'Evaluator pass/fail status, issues, required changes, and recommendation.',
              },
            ],
            quality_gates: [
              'all_required_evaluators_passed',
              'promotion_policy_satisfied',
              'next_action_explicit',
              'user_decision_required_for_side_effects',
            ],
            required_evidence: ['promotion_evaluator', 'next_action', 'capability_run_summary'],
            prompts: [
              {
                id: 'qualify-result',
                label: 'Qualify build result',
                system_template:
                  'Do not approve capabilities. Summarize evidence and recommend the next safe lifecycle action.',
                user_template:
                  'Evaluator summary: {{evaluator_summary}}\nReturn qualification, blockers, and next action.',
                variables: ['evaluator_summary'],
                output_schema_json: { type: 'object', required: ['qualification', 'next_action'] },
              },
            ],
          },
        ],
      },
    ],
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asStringArray(value: unknown, limit = 50): string[] {
  return Array.isArray(value)
    ? Array.from(
        new Set(
          value
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter((item) => item.length > 0)
        )
      ).slice(0, limit)
    : []
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(Math.floor(number), max))
}

function normalizedRole(value: unknown): CapabilityBuildPlanStepRole {
  return VALID_ROLES.includes(value as CapabilityBuildPlanStepRole)
    ? (value as CapabilityBuildPlanStepRole)
    : 'extract'
}

function normalizedFieldType(value: unknown): CapabilityBuilderFieldType {
  return VALID_FIELD_TYPES.includes(value as CapabilityBuilderFieldType)
    ? (value as CapabilityBuilderFieldType)
    : 'text'
}

function normalizeConfig(value: unknown): CapabilityBuilderConfig {
  const record = asRecord(value)
  const steps = Array.isArray(record.steps) ? record.steps : []
  return {
    version: CONFIG_VERSION,
    steps: steps.slice(0, 12).map((stepValue, stepIndex) => {
      const step = asRecord(stepValue)
      const loops = Array.isArray(step.loops) ? step.loops : []
      return {
        id: asString(step.id, `step-${stepIndex + 1}`).trim() || `step-${stepIndex + 1}`,
        enabled: asBoolean(step.enabled, true),
        role: normalizedRole(step.role),
        title: asString(step.title, `Step ${stepIndex + 1}`).trim() || `Step ${stepIndex + 1}`,
        objective: asString(step.objective).trim(),
        loops: loops.slice(0, 12).map((loopValue, loopIndex) => {
          const loop = asRecord(loopValue)
          const fields = Array.isArray(loop.fields) ? loop.fields : []
          const prompts = Array.isArray(loop.prompts) ? loop.prompts : []
          return {
            id: asString(loop.id, `loop-${loopIndex + 1}`).trim() || `loop-${loopIndex + 1}`,
            label: asString(loop.label, `Loop ${loopIndex + 1}`).trim() || `Loop ${loopIndex + 1}`,
            max_attempts: numberInRange(loop.max_attempts, 8, 1, 20),
            sleep_ms: numberInRange(loop.sleep_ms, 0, 0, 120_000),
            fields: fields.slice(0, 30).map((fieldValue, fieldIndex) => {
              const field = asRecord(fieldValue)
              const key =
                asString(field.key, `field_${fieldIndex + 1}`).trim() || `field_${fieldIndex + 1}`
              return {
                key,
                label: asString(field.label, key).trim() || key,
                type: normalizedFieldType(field.type),
                required: asBoolean(field.required, false),
                default_value: field.default_value ?? null,
                help_text: asString(field.help_text).trim(),
                options: asStringArray(field.options, 50),
              }
            }),
            quality_gates: asStringArray(loop.quality_gates, 50),
            required_evidence: asStringArray(loop.required_evidence, 50),
            prompts: prompts.slice(0, 20).map((promptValue, promptIndex) => {
              const prompt = asRecord(promptValue)
              const id =
                asString(prompt.id, `prompt-${promptIndex + 1}`).trim() ||
                `prompt-${promptIndex + 1}`
              return {
                id,
                label: asString(prompt.label, id).trim() || id,
                system_template: asString(prompt.system_template),
                user_template: asString(prompt.user_template),
                variables: asStringArray(prompt.variables, 50),
                output_schema_json: asRecord(prompt.output_schema_json),
              }
            }),
          }
        }),
      }
    }),
  }
}

function computeConfigHash(config: CapabilityBuilderConfig): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ capability_builder_config: config }))
    .digest('hex')
}

function roleAliases(role: string): CapabilityBuildPlanStepRole[] {
  if (role === 'extract') return ['extract', 'discover', 'verify']
  if (role === 'discover') return ['discover', 'extract', 'verify']
  if (role === 'side_effect_action') return ['side_effect_action', 'dry_run_preview', 'verify']
  return [normalizedRole(role), 'verify']
}

export class CapabilityBuilderSettingsService {
  constructor(private db: Kysely<Database> = getDatabase()) {}

  emptyConfig(): CapabilityBuilderConfig {
    return emptyConfig()
  }

  defaultConfig(): CapabilityBuilderConfig {
    return defaultConfig()
  }

  normalizeConfig(value: unknown): CapabilityBuilderConfig {
    return normalizeConfig(value)
  }

  computeConfigHash(config: CapabilityBuilderConfig): string {
    return computeConfigHash(config)
  }

  private mapRow(row: Database['capability_builder_settings']): CapabilityBuilderSetting {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      description: row.description,
      status: row.status,
      is_builtin_default: row.is_builtin_default,
      config_json: normalizeConfig(row.config_json),
      config_hash: row.config_hash,
      created_by_user_id: row.created_by_user_id,
      activated_at: row.activated_at ? new Date(row.activated_at).toISOString() : null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    }
  }

  async ensureDefaultSetting(
    tenantId: string,
    userId: string | null = null
  ): Promise<CapabilityBuilderSetting> {
    const existing = await this.db
      .selectFrom('capability_builder_settings')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('is_builtin_default', '=', true)
      .executeTakeFirst()
    if (existing) return this.mapRow(existing)

    const config = defaultConfig()
    const now = new Date()
    const inserted = await this.db
      .insertInto('capability_builder_settings')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        name: 'SARA Quality Default',
        description:
          'Built-in quality-first Capability Builder profile. Load it into the editor or activate it explicitly.',
        status: 'draft',
        is_builtin_default: true,
        config_json: jsonb(config) as any,
        config_hash: computeConfigHash(config),
        created_by_user_id: userId,
        activated_at: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.mapRow(inserted)
  }

  async getState(tenantId: string, userId: string | null = null): Promise<CapabilityBuilderState> {
    const defaultSetting = await this.ensureDefaultSetting(tenantId, userId)
    const settings = await this.listSettings(tenantId)
    return {
      settings,
      active_setting: settings.find((setting) => setting.status === 'active') ?? null,
      empty_config: emptyConfig(),
      default_setting:
        settings.find((setting) => setting.id === defaultSetting.id) ?? defaultSetting,
    }
  }

  async listSettings(tenantId: string): Promise<CapabilityBuilderSetting[]> {
    const rows = await this.db
      .selectFrom('capability_builder_settings')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '!=', 'archived')
      .orderBy('status', 'asc')
      .orderBy('updated_at', 'desc')
      .execute()
    return rows.map((row) => this.mapRow(row))
  }

  async getSetting(tenantId: string, settingId: string): Promise<CapabilityBuilderSetting | null> {
    const row = await this.db
      .selectFrom('capability_builder_settings')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', settingId)
      .executeTakeFirst()
    return row ? this.mapRow(row) : null
  }

  async getActiveSetting(tenantId: string): Promise<CapabilityBuilderSetting | null> {
    const row = await this.db
      .selectFrom('capability_builder_settings')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .executeTakeFirst()
    return row ? this.mapRow(row) : null
  }

  async createDraft(input: {
    tenantId: string
    userId?: string | null
    name: string
    description?: string | null
    config: unknown
  }): Promise<CapabilityBuilderSetting> {
    const config = normalizeConfig(input.config)
    const now = new Date()
    const inserted = await this.db
      .insertInto('capability_builder_settings')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        status: 'draft',
        is_builtin_default: false,
        config_json: jsonb(config) as any,
        config_hash: computeConfigHash(config),
        created_by_user_id: input.userId ?? null,
        activated_at: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.mapRow(inserted)
  }

  async updateDraft(input: {
    tenantId: string
    settingId: string
    name: string
    description?: string | null
    config: unknown
  }): Promise<CapabilityBuilderSetting> {
    const existing = await this.getSetting(input.tenantId, input.settingId)
    if (!existing) throw new Error('Capability builder setting not found')
    if (existing.is_builtin_default) {
      throw new Error('Built-in defaults cannot be edited. Use Save As to create a draft copy.')
    }
    if (existing.status !== 'draft') {
      throw new Error('Only draft builder settings can be edited')
    }

    const config = normalizeConfig(input.config)
    const updated = await this.db
      .updateTable('capability_builder_settings')
      .set({
        name: input.name.trim(),
        description: input.description?.trim() || null,
        config_json: jsonb(config) as any,
        config_hash: computeConfigHash(config),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.settingId)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.mapRow(updated)
  }

  async activate(input: {
    tenantId: string
    settingId: string
    userId?: string | null
  }): Promise<CapabilityBuilderSetting> {
    const existing = await this.getSetting(input.tenantId, input.settingId)
    if (!existing) throw new Error('Capability builder setting not found')
    if (existing.status === 'archived') throw new Error('Archived settings cannot be activated')

    const now = new Date()
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('capability_builder_settings')
        .set({ status: 'draft', activated_at: null, updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'active')
        .execute()
      await trx
        .updateTable('capability_builder_settings')
        .set({
          status: 'active',
          activated_at: now,
          updated_at: now,
          created_by_user_id: existing.created_by_user_id ?? input.userId ?? null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.settingId)
        .execute()
    })

    const activated = await this.getSetting(input.tenantId, input.settingId)
    if (!activated) throw new Error('Activated builder setting not found')
    return activated
  }

  auditSummary(setting: CapabilityBuilderSetting | null) {
    if (!setting) return null
    return {
      setting_id: setting.id,
      name: setting.name,
      config_hash: setting.config_hash,
      status: setting.status,
      config_version: setting.config_json.version,
      step_count: setting.config_json.steps.length,
      is_builtin_default: setting.is_builtin_default,
    }
  }

  controlsFor(input: {
    setting: CapabilityBuilderSetting | null
    role: string | null | undefined
    sideEffectLevel: CapabilitySideEffectLevel
    baselineMaxAttempts: number
  }): CapabilityBuilderAttemptControls {
    if (!input.setting) return {}
    const roles = roleAliases(input.role || 'extract')
    const matchingSteps = input.setting.config_json.steps.filter(
      (candidate) => candidate.enabled && roles.includes(candidate.role)
    )
    const candidateSteps =
      matchingSteps.length > 0
        ? matchingSteps
        : input.setting.config_json.steps.filter((candidate) => candidate.enabled)
    const candidates = candidateSteps.flatMap((step) =>
      step.loops.map((loop) => ({
        step,
        loop,
      }))
    )
    const selected = candidates.sort(
      (left, right) => right.loop.max_attempts - left.loop.max_attempts
    )[0]
    const step = selected?.step ?? null
    const loop = selected?.loop ?? null
    if (!step || !loop) return {}

    return {
      maxAttempts: Math.max(input.baselineMaxAttempts, loop.max_attempts),
      sleepMs: loop.sleep_ms,
      matched_step_id: step.id,
      matched_loop_id: loop.id,
    }
  }
}

export const capabilityBuilderSettingsService = new CapabilityBuilderSettingsService()
