/**
 * Agent Policy Guard Middleware
 *
 * Enforces server-side policy checks for AI Employees.
 * Ensures capabilities are granted via policy, not prompt text.
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

import { FastifyRequest } from 'fastify'
import { getDatabase } from '../config/database'
import { AuthError } from './auth'
import { normalizeLegacyToolName } from '../ai-employees/canonical/tools/legacy-tool-names'

export interface PolicyCheckResult {
  allowed: boolean
  reason?: string
  requiresApproval?: boolean
  approvers?: string[]
}

function normalizeAllowedTools(raw: unknown): Set<string> {
  if (Array.isArray(raw)) {
    return new Set(
      raw
        .map((item) => String(item).trim())
        .filter(Boolean)
        .map(normalizeLegacyToolName)
    )
  }

  if (typeof raw === 'string') {
    return new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .map(normalizeLegacyToolName)
    )
  }

  if (raw && typeof raw === 'object') {
    return new Set(
      Object.entries(raw as Record<string, unknown>)
        .filter(([, value]) => value === true || value === 1 || value === 'true')
        .map(([key]) => key.trim())
        .filter(Boolean)
        .map(normalizeLegacyToolName)
    )
  }

  return new Set()
}

function normalizeApprovalRules(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}

  const normalized: Record<string, string[]> = {}
  for (const [toolName, approvers] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(approvers)) continue
    const values = approvers.map((item) => String(item).trim()).filter(Boolean)
    if (values.length > 0) normalized[normalizeLegacyToolName(toolName)] = values
  }

  return normalized
}

export class AgentPolicyGuard {
  private db = getDatabase()

  /**
   * Check if agent can execute a specific tool
   */
  async canExecuteTool(
    agentId: string,
    toolName: string,
    _params: any
  ): Promise<PolicyCheckResult> {
    // 1. Get agent with policy
    const agent = await this.db
      .selectFrom('agent')
      .innerJoin('ai_policy', 'ai_policy.id', 'agent.policy_id')
      .where('agent.id', '=', agentId)
      .select([
        'ai_policy.allowed_tools',
        'ai_policy.approval_rules',
        'ai_policy.rate_limits',
        'agent.status',
      ])
      .executeTakeFirst()

    if (!agent) {
      return { allowed: false, reason: 'Agent not found or has no policy' }
    }

    if (agent.status !== 'active') {
      return { allowed: false, reason: 'Agent is not active' }
    }

    // PPW-101: compare on the CURRENT name on both sides — stored grants and approval keys are
    // canonicalized above, and an in-flight historical name must not be denied a granted call
    // nor slip past a required approval.
    const currentToolName = normalizeLegacyToolName(toolName)
    // Empty allowlists are treated as "not restricted" for consistency with resolveTools.
    const allowedTools = normalizeAllowedTools(agent.allowed_tools)
    if (allowedTools.size > 0 && !allowedTools.has('*') && !allowedTools.has(currentToolName)) {
      return {
        allowed: false,
        reason: `Tool '${toolName}' not in agent's allowed list`,
      }
    }

    // 3. Check if approval required
    const approvalRules = normalizeApprovalRules(agent.approval_rules)
    if (approvalRules[currentToolName]) {
      return {
        allowed: false, // Blocked until approved
        requiresApproval: true,
        approvers: approvalRules[currentToolName],
      }
    }

    // 4. TODO: Check rate limits (implement in future task)

    return { allowed: true }
  }

  /**
   * Check if agent can access specific data
   */
  async canAccessData(
    agentId: string,
    scope: {
      entityType: 'contact' | 'company' | 'project'
      entityId: string
    }
  ): Promise<boolean> {
    const agent = await this.db
      .selectFrom('agent')
      .innerJoin('ai_policy', 'ai_policy.id', 'agent.policy_id')
      .where('agent.id', '=', agentId)
      .select(['ai_policy.data_scope'])
      .executeTakeFirst()

    if (!agent) {
      return false
    }

    const dataScope = agent.data_scope as {
      projects?: string[]
      companies?: string[]
      contacts?: string[]
    }

    switch (scope.entityType) {
      case 'project':
        return dataScope.projects?.includes(scope.entityId) ?? false
      case 'company':
        return dataScope.companies?.includes(scope.entityId) ?? false
      case 'contact':
        return dataScope.contacts?.includes(scope.entityId) ?? false
      default:
        return false
    }
  }
}

export const agentPolicyGuard = new AgentPolicyGuard()

/**
 * Middleware to require agent policy compliance
 */
export async function requireAgentPolicy(
  request: FastifyRequest,
  toolName?: string
): Promise<void> {
  const agentId = request.headers['x-agent-id'] as string

  if (!agentId) {
    throw new AuthError('Missing agent identifier')
  }

  if (toolName) {
    const result = await agentPolicyGuard.canExecuteTool(agentId, toolName, request.body)

    if (!result.allowed) {
      if (result.requiresApproval) {
        throw new AuthError(
          `Tool '${toolName}' requires approval from: ${result.approvers?.join(', ')}`
        )
      }
      throw new AuthError(result.reason || 'Policy violation')
    }
  }
}
