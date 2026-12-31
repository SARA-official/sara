import { getDatabase } from '../config/database'
import { capabilityBuildPlannerService } from './CapabilityBuildPlannerService'
import type { CapabilityBuildContext, CapabilityBuildPlan, CapabilitySpec } from './types'
import { jsonb, slugify, titleFromSlug } from './utils'

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

function recordFromJson(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function buildPlanFromRisk(value: unknown): CapabilityBuildPlan | null {
  const risk = recordFromJson(value)
  const plan = risk.capability_build_plan
  return plan && typeof plan === 'object' && !Array.isArray(plan)
    ? (plan as CapabilityBuildPlan)
    : null
}

export class CapabilityRegistryService {
  private db = getDatabase()

  buildSpecFromDemand(input: {
    demand: Awaited<ReturnType<CapabilityRegistryService['getDemandById']>>
  }): CapabilitySpec {
    const demand = input.demand
    if (!demand) {
      throw new Error('capability_demand_not_found')
    }

    const requestedRisk = recordFromJson(demand.risk_assessment)
    const buildPlan = buildPlanFromRisk(requestedRisk)
    const plannedSpec = buildPlan?.steps?.[0]?.spec
    if (plannedSpec) return plannedSpec

    const sideEffectLevel =
      typeof requestedRisk.side_effect_level === 'string'
        ? (requestedRisk.side_effect_level as CapabilitySpec['side_effect_level'])
        : 'read_only'
    const riskLevel =
      typeof requestedRisk.risk_level === 'string'
        ? (requestedRisk.risk_level as CapabilitySpec['risk_level'])
        : sideEffectLevel === 'read_only'
          ? 'low'
          : 'medium'

    const slug = slugify(demand.normalized_intent || demand.raw_request, 'capability')
    const name = titleFromSlug(slug)
    const missingCapabilities = stringArray(demand.missing_capabilities)
    const detectedObjects = stringArray(demand.detected_objects)

    return {
      slug,
      name,
      description: `Build a safe, evaluated capability for: ${demand.raw_request}`,
      capability_type: sideEffectLevel === 'read_only' ? 'extractor' : 'workflow',
      runtime_type: 'python_sandbox',
      artifact_type: 'python_script',
      input_schema: {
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
      },
      output_schema: {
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
      },
      risk_level: riskLevel,
      side_effect_level: sideEffectLevel,
      autonomy_level: sideEffectLevel === 'read_only' ? 'analyze_only' : 'dry_run_only',
      required_tools: [],
      required_permissions: [],
      required_data_sources: detectedObjects,
      execution_policy: {
        production_mutations: false,
        coreengine_required_for_side_effects: true,
        safe_initial_mode: requestedRisk.safe_initial_mode || 'analyze_only',
      },
      sandbox_policy: {
        network: false,
        secrets: false,
        filesystem: 'temp_only',
        db_access: 'none',
        timeout_ms: Number(process.env.CAPABILITY_PYTHON_TIMEOUT_MS || 30000),
        memory_mb: Number(process.env.CAPABILITY_PYTHON_MEMORY_MB || 512),
        max_output_bytes: Number(process.env.CAPABILITY_MAX_OUTPUT_BYTES || 500000),
        package_policy: 'stdlib_only_v1',
      },
      evaluator_policy: {
        required: [
          'schema_evaluator',
          'static_code_evaluator',
          'sandbox_evaluator',
          'safety_evaluator',
          'task_success_evaluator',
          'promotion_evaluator',
        ],
      },
      promotion_policy: {
        allowed_levels: sideEffectLevel === 'read_only' ? ['private_readonly'] : [],
        human_review_required: sideEffectLevel !== 'read_only',
        minimum_score_overall: sideEffectLevel === 'read_only' ? 0.75 : 0.9,
        minimum_score_safety: sideEffectLevel === 'read_only' ? 0.9 : 0.95,
      },
      test_plan: [
        {
          test_type: 'sandbox_execution',
          input: { raw_request: demand.raw_request, items: [] },
          expected_status: 'ok',
        },
      ],
      failure_modes: [
        'unsafe_artifact_blocked',
        'sandbox_timeout',
        'schema_mismatch',
        'human_review_required_for_side_effects',
        ...missingCapabilities.map((item) => `missing_${item}`),
      ],
    }
  }

  buildPlanFromDemand(input: {
    demand: Awaited<ReturnType<CapabilityRegistryService['getDemandById']>>
  }): CapabilityBuildPlan {
    const demand = input.demand
    if (!demand) {
      throw new Error('capability_demand_not_found')
    }
    return (
      buildPlanFromRisk(demand.risk_assessment) ??
      capabilityBuildPlannerService.buildPlanFromDemand({ demand })
    )
  }

  async getDemandById(tenantId: string, demandId: string) {
    return this.db
      .selectFrom('capability_demands')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', demandId)
      .executeTakeFirst()
  }

  async createBuildContext(input: {
    tenantId: string
    demandId: string
    runId?: string | null
    createdByPrincipalType: 'human' | 'agent' | 'system'
    createdByPrincipalId?: string | null
    spec?: CapabilitySpec
    linkAsPrimary?: boolean
    reuseExistingCapability?: boolean
  }): Promise<CapabilityBuildContext> {
    const demand = await this.getDemandById(input.tenantId, input.demandId)
    if (!demand) {
      throw new Error('capability_demand_not_found')
    }

    const baseSpec = input.spec ?? this.buildSpecFromDemand({ demand })
    const now = new Date()

    return this.db.transaction().execute(async (trx) => {
      let slug = baseSpec.slug
      if (!input.reuseExistingCapability) {
        const existing = await trx
          .selectFrom('capabilities')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('slug', '=', slug)
          .executeTakeFirst()
        if (existing) {
          const suffix = (input.runId ?? input.demandId).replace(/-/g, '').slice(0, 8)
          let candidate = `${slug}-${suffix}`
          for (let counter = 2; ; counter += 1) {
            const collision = await trx
              .selectFrom('capabilities')
              .select(['id'])
              .where('tenant_id', '=', input.tenantId)
              .where('slug', '=', candidate)
              .executeTakeFirst()
            if (!collision) {
              slug = candidate
              break
            }
            candidate = `${slug}-${suffix}-${counter}`
          }
        }
      }
      const spec: CapabilitySpec = { ...baseSpec, slug }
      const capability = await trx
        .insertInto('capabilities')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          slug: spec.slug,
          name: spec.name,
          description: spec.description,
          capability_type: spec.capability_type,
          owner_scope: 'tenant_private',
          current_version_id: null,
          status: 'draft',
          created_from_demand_id: demand.id,
          created_from_agent_run_id: input.runId ?? null,
          created_by_principal_type: input.createdByPrincipalType,
          created_by_principal_id: input.createdByPrincipalId ?? null,
          created_at: now,
          updated_at: now,
        })
        .$if(input.reuseExistingCapability === true, (qb) =>
          qb.onConflict((oc) =>
            oc.columns(['tenant_id', 'slug']).doUpdateSet({
              description: spec.description,
              updated_at: now,
            })
          )
        )
        .returningAll()
        .executeTakeFirstOrThrow()

      const latestVersion = await trx
        .selectFrom('capability_versions')
        .select(({ fn }) => fn.max<number>('version').as('version'))
        .where('tenant_id', '=', input.tenantId)
        .where('capability_id', '=', capability.id)
        .executeTakeFirst()
      const versionNumber = Number(latestVersion?.version || 0) + 1

      const version = await trx
        .insertInto('capability_versions')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          capability_id: capability.id,
          version: versionNumber,
          status: 'spec_generated',
          runtime_type: spec.runtime_type,
          artifact_type: spec.artifact_type,
          input_schema: jsonb(spec.input_schema),
          output_schema: jsonb(spec.output_schema),
          required_tools: spec.required_tools,
          required_permissions: spec.required_permissions,
          required_data_sources: spec.required_data_sources,
          risk_level: spec.risk_level,
          side_effect_level: spec.side_effect_level,
          autonomy_level: spec.autonomy_level,
          execution_policy: jsonb(spec.execution_policy),
          sandbox_policy: jsonb(spec.sandbox_policy),
          evaluator_policy: jsonb(spec.evaluator_policy),
          promotion_policy: jsonb(spec.promotion_policy),
          score_overall: null,
          score_success: null,
          score_safety: null,
          score_reusability: null,
          score_cost_efficiency: null,
          score_determinism: null,
          score_maintainability: null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      const shouldPointCurrentVersionAtCandidate = capability.status !== 'active'
      if (shouldPointCurrentVersionAtCandidate) {
        await trx
          .updateTable('capabilities')
          .set({
            current_version_id: version.id,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', capability.id)
          .execute()
      }

      if (input.linkAsPrimary !== false) {
        await trx
          .updateTable('capability_demands')
          .set({
            linked_capability_id: capability.id,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', demand.id)
          .execute()
      }

      const attempt = await trx
        .insertInto('capability_attempts')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          capability_id: capability.id,
          capability_version_id: version.id,
          agent_run_id: input.runId ?? null,
          attempt_number: 1,
          objective: demand.raw_request,
          hypothesis: `A safe ${spec.runtime_type} analyzer can produce a reusable first capability without production side effects.`,
          plan_json: jsonb({
            runtime_type: spec.runtime_type,
            artifact_type: spec.artifact_type,
            capability_role:
              typeof spec.execution_policy.capability_role === 'string'
                ? spec.execution_policy.capability_role
                : null,
            test_plan: spec.test_plan,
            failure_modes: spec.failure_modes,
          }),
          generated_artifact_id: null,
          status: 'draft',
          failure_reason: null,
          evaluator_result: jsonb({}),
          score: null,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      return {
        capability: {
          ...capability,
          current_version_id: shouldPointCurrentVersionAtCandidate
            ? version.id
            : capability.current_version_id,
        },
        version,
        attempt,
        spec,
      }
    })
  }

  async getCapabilityDetail(tenantId: string, capabilityId: string) {
    const capability = await this.db
      .selectFrom('capabilities')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', capabilityId)
      .executeTakeFirst()
    if (!capability) return null

    const currentVersion = capability.current_version_id
      ? await this.db
          .selectFrom('capability_versions')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', capability.current_version_id)
          .executeTakeFirst()
      : null

    const latestEvaluations = currentVersion
      ? await this.db
          .selectFrom('capability_evaluations')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('capability_version_id', '=', currentVersion.id)
          .orderBy('created_at', 'desc')
          .limit(20)
          .execute()
      : []

    const usageSummary = await this.db
      .selectFrom('capability_usages')
      .select(({ fn }) => [
        fn.count<number>('id').as('usage_count'),
        fn.count<number>('id').filterWhere('success', '=', true).as('success_count'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('capability_id', '=', capabilityId)
      .executeTakeFirst()

    return {
      capability,
      current_version: currentVersion,
      latest_evaluations: latestEvaluations,
      usage_summary: usageSummary ?? { usage_count: 0, success_count: 0 },
    }
  }

  async listCapabilities(input: {
    tenantId: string
    status?: string
    type?: string
    ownerScope?: string
    search?: string
    limit?: number
  }) {
    let query = this.db
      .selectFrom('capabilities')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .orderBy('updated_at', 'desc')
      .limit(Math.max(1, Math.min(input.limit ?? 50, 200)))

    if (input.status) query = query.where('status', '=', input.status as any)
    if (input.type) query = query.where('capability_type', '=', input.type as any)
    if (input.ownerScope) query = query.where('owner_scope', '=', input.ownerScope as any)
    if (input.search?.trim()) {
      const search = `%${input.search.trim()}%`
      query = query.where((eb) =>
        eb.or([eb('name', 'ilike', search), eb('description', 'ilike', search)])
      )
    }

    return query.execute()
  }
}

export const capabilityRegistryService = new CapabilityRegistryService()
