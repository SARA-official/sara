import { sql } from 'kysely'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
/**
 * Agent Service
 *
 * Manages AI agent instances and execution
 * Following spec Chapter 4.2.1: Service Layer Pattern
 */

import { getDatabase } from '../config/database'
import type { Database, AgentTable } from '../config/database'
import type { BaseAgent, Message, AgentResponse } from '../agents/BaseAgent'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'

type AgentInsert = Omit<
  AgentTable,
  | 'id'
  | 'created_at'
  | 'updated_at'
  | 'agent_key'
  | 'display_name'
  | 'avatar_url'
  | 'prompt_fragment'
  | 'department'
  | 'role_name'
  | 'reports_to_role_name'
  | 'presence'
> & {
  agent_key?: string
  display_name?: string
  avatar_url?: string | null
  prompt_fragment?: string | null
  department?: string | null
  role_name?: string | null
  reports_to_role_name?: string | null
  presence?: string | null
}

interface AgentUpdateInput {
  name?: string
  display_name?: string | null
  status?: 'active' | 'disabled' | 'archived'
  role?: string
  default_role_id?: string | null
  policy_id?: string | null
  personality_profile_id?: string | null
  llm_profile_id?: string | null
  hat_id?: string | null
  capabilities?: any
  active_projects?: any
  prompt_fragment?: string | null
  department?: string | null
  role_name?: string | null
  reports_to_role_name?: string | null
  presence?: string | null
}

type AgentUpdate = Partial<
  Pick<
    AgentTable,
    | 'name'
    | 'display_name'
    | 'status'
    | 'role'
    | 'default_role_id'
    | 'policy_id'
    | 'personality_profile_id'
    | 'llm_profile_id'
    | 'hat_id'
    | 'capabilities'
    | 'active_projects'
    | 'prompt_fragment'
    | 'department'
    | 'role_name'
    | 'reports_to_role_name'
    | 'presence'
  >
>

export class AgentService {
  constructor(private db = getDatabase()) {}

  private privateAgentVisibility() {
    return sql<boolean>`NOT EXISTS (SELECT 1 FROM user_settings binding WHERE binding.tenant_id=agent.tenant_id AND binding.key='sara.proactive' AND binding.value->>'agent_id'=agent.id::text AND binding.user_id IS DISTINCT FROM ${getDatabaseTenantContext()?.userId ?? null}::uuid)`
  }
  private async assertOrdinaryAgentMutation(id: string) {
    const binding = await this.db.selectFrom('user_settings').select('id').where('key', '=', 'sara.proactive')
      .where(sql<boolean>`value->>'agent_id'=${id}`).executeTakeFirst()
    if (binding) throw new OperationError('The fixed Proactive employee is managed through Proactive settings.', 'PROACTIVE_AGENT_FIXED', 409)
  }

  /**
   * List all agents for a tenant
   */
  async list(tenantId: string): Promise<AgentTable[]> {
    let query = this.db.selectFrom('agent').selectAll().where('tenant_id', '=', tenantId).where(this.privateAgentVisibility())

    return query.orderBy('created_at', 'desc').execute()
  }

  /**
   * Get agent by ID
   */
  async getById(id: string): Promise<AgentTable | null> {
    const agent = await this.db
      .selectFrom('agent')
      .selectAll()
      .where('id', '=', id)
      .where(this.privateAgentVisibility())
      .executeTakeFirst()

    return agent || null
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<AgentTable | null> {
    const agent = await this.db
      .selectFrom('agent')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where(this.privateAgentVisibility())
      .executeTakeFirst()

    return agent || null
  }

  /**
   * Create new agent
   */
  async create(input: AgentInsert): Promise<AgentTable> {
    const keySource = (input.agent_key || input.name || 'agent').trim().toLowerCase()
    const key = keySource.replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'agent'
    const agent = await this.db
      .insertInto('agent')
      .values({
        ...input,
        agent_key: input.agent_key ?? `${key}-${crypto.randomUUID().slice(0, 8)}`,
        display_name: input.display_name ?? input.name,
        avatar_url: input.avatar_url ?? null,
        prompt_fragment: input.prompt_fragment ?? null,
        department: input.department ?? null,
        role_name: input.role_name ?? input.role ?? null,
        reports_to_role_name: input.reports_to_role_name ?? null,
        presence: input.presence ?? null,
        id: crypto.randomUUID(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return agent
  }

  /**
   * Update agent
   */
  async update(id: string, data: AgentUpdate): Promise<AgentTable> {
    // Check if agent exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Agent not found', 'NOT_FOUND', 404)
    }
    await this.assertOrdinaryAgentMutation(id)

    const agent = await this.db
      .updateTable('agent')
      .set({
        ...data,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()

    return agent
  }

  /**
   * Delete agent (soft delete by archiving)
   */
  async delete(id: string): Promise<void> {
    // Check if agent exists
    const existing = await this.getById(id)
    if (!existing) {
      throw new OperationError('Agent not found', 'NOT_FOUND', 404)
    }
    await this.assertOrdinaryAgentMutation(id)

    // Soft delete by archiving
    await this.db
      .updateTable('agent')
      .set({
        status: 'archived',
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute()
  }

  /**
   * Instantiate and run an agent
   */
  async runAgent(
    agent: BaseAgent,
    context: {
      tenantId: string
      contactId?: string
      projectId?: string
      interactionId?: string
    }
  ): Promise<AgentResponse> {
    // Prepare context messages
    const contextMessages = await agent.prepareContext(context)

    // Build system prompt
    const systemPrompt = agent.buildSystemPrompt()
    const messages: Message[] = [{ role: 'system', content: systemPrompt }, ...contextMessages]

    // Execute agent
    const response = await agent.execute(messages)

    // TODO: Track token usage and costs in database
    // await this.trackAgentUsage(context.tenantId, response);

    return response
  }

  /**
   * Manage agent context window
   * Ensures agent has relevant context without exceeding limits
   */
  async manageContextWindow(
    agent: BaseAgent,
    context: {
      tenantId: string
      contactId?: string
      projectId?: string
      interactionId?: string
    },
    maxTokens: number = 128000 // GPT-4o context window
  ): Promise<Message[]> {
    // Prepare full context
    const contextMessages = await agent.prepareContext(context)

    const systemPrompt = agent.buildSystemPrompt()
    const allMessages: Message[] = [{ role: 'system', content: systemPrompt }, ...contextMessages]

    // Check if context fits
    if (agent['willContextFit'](allMessages, maxTokens)) {
      return allMessages
    }

    // Truncate to fit
    return agent['truncateMessagesToFit'](allMessages, maxTokens)
  }

  /**
   * Track agent usage for cost monitoring
   */
  private async trackAgentUsage(tenantId: string, response: AgentResponse): Promise<void> {
    // TODO: Implement usage tracking
    // - Store in database
    // - Update daily/monthly totals
    // - Check against limits
  }

  /**
   * Get agent statistics
   */
  async getAgentStats(tenantId: string): Promise<{
    totalTokens: number
    totalCost: number
    requestCount: number
  }> {
    // TODO: Implement stats retrieval
    return {
      totalTokens: 0,
      totalCost: 0,
      requestCount: 0,
    }
  }
}

// Export singleton instance
export const agentService = new AgentService()
