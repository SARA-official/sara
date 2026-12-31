import { getDatabase } from '../config/database'
import { capabilityBuildPlannerService } from './CapabilityBuildPlannerService'
import type { CreateCapabilityDemandInput } from './types'
import { jsonb, normalizeIntent } from './utils'

export class CapabilityDemandService {
  private db = getDatabase()

  async createDemand(input: CreateCapabilityDemandInput) {
    const now = new Date()
    const demand = await this.db
      .insertInto('capability_demands')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenant_id,
        user_id: input.user_id ?? null,
        source_message_id: input.source_message_id ?? null,
        source_agent_run_id: input.source_agent_run_id ?? null,
        raw_request: input.raw_request,
        normalized_intent: normalizeIntent(input.raw_request),
        detected_domain: input.evaluation.detected_domain,
        detected_objects: jsonb(input.evaluation.detected_objects),
        detected_side_effects: jsonb(input.evaluation.detected_side_effects),
        detected_volume: input.evaluation.detected_volume,
        requires_persistent_state: input.evaluation.requires_persistent_state,
        requires_new_tool: input.evaluation.requires_new_tool,
        requires_verification: input.evaluation.requires_verification,
        can_execute_with_existing_tools: input.evaluation.can_execute_with_existing_tools,
        missing_capabilities: jsonb(input.evaluation.missing_capabilities),
        risk_assessment: jsonb({
          reason: input.evaluation.reason,
          risk_level: input.evaluation.risk_level,
          side_effect_level: input.evaluation.side_effect_level,
          safe_initial_mode: input.evaluation.safe_initial_mode,
        }),
        status: input.evaluation.should_start_capability_run ? 'gap_detected' : 'classified',
        linked_capability_id: null,
        confidence: input.evaluation.confidence,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    const capabilityBuildPlan = capabilityBuildPlannerService.buildPlanFromDemand({ demand })
    return this.db
      .updateTable('capability_demands')
      .set({
        risk_assessment: jsonb({
          reason: input.evaluation.reason,
          risk_level: input.evaluation.risk_level,
          side_effect_level: input.evaluation.side_effect_level,
          safe_initial_mode: input.evaluation.safe_initial_mode,
          capability_build_plan: capabilityBuildPlan,
        }),
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenant_id)
      .where('id', '=', demand.id)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  async getDemand(tenantId: string, demandId: string) {
    return this.db
      .selectFrom('capability_demands')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', demandId)
      .executeTakeFirst()
  }

  async listDemands(input: { tenantId: string; status?: string; limit?: number }) {
    let query = this.db
      .selectFrom('capability_demands')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .orderBy('created_at', 'desc')
      .limit(Math.max(1, Math.min(input.limit ?? 50, 200)))

    if (input.status) {
      query = query.where('status', '=', input.status as any)
    }

    return query.execute()
  }

  async markRunCreated(input: {
    tenantId: string
    demandId: string
    sourceAgentRunId: string
  }): Promise<void> {
    await this.db
      .updateTable('capability_demands')
      .set({
        status: 'capability_run_created',
        source_agent_run_id: input.sourceAgentRunId,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.demandId)
      .execute()
  }

  async linkCapability(input: {
    tenantId: string
    demandId: string
    capabilityId: string
    status?: 'existing_capability_found' | 'capability_run_created' | 'closed'
  }): Promise<void> {
    await this.db
      .updateTable('capability_demands')
      .set({
        linked_capability_id: input.capabilityId,
        status: input.status ?? 'capability_run_created',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.demandId)
      .execute()
  }
}

export const capabilityDemandService = new CapabilityDemandService()
