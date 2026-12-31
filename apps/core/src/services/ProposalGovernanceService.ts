import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'

export const PROPOSAL_FEATURE_KEYS = [
  'contacts',
  'tasks',
  'mails',
  'calendar',
  'notes',
  'projects',
  'companies',
  'inbox',
  'chat',
] as const

export type ProposalFeatureKey = (typeof PROPOSAL_FEATURE_KEYS)[number]

export const PROPOSAL_TYPES = [
  'draft_reply',
  'summary',
  'next_action',
  'email_draft',
  'action_plan',
  'response_strategy',
] as const

export type ProposalType = (typeof PROPOSAL_TYPES)[number]

export interface ProposalAutomationFeatureRule {
  enabled: boolean
  daily_limit: number
  route_limits: Record<string, number>
  allowed_agent_ids: string[]
  allowed_proposal_types: string[]
}

export interface ProposalAutomationSettings {
  global_daily_limit: number
  enforce_policy_scope: boolean
  features: Record<ProposalFeatureKey, ProposalAutomationFeatureRule>
}

interface AssertCanCreateInput {
  tenantId: string
  userId: string
  agentId: string
  proposalType: string
  contactId?: string | null
  projectId?: string | null
  sourceFeature?: string | null
  sourceRoute?: string | null
  sourceEntityType?: string | null
  sourceEntityId?: string | null
}

function createDefaultFeatureRule(): ProposalAutomationFeatureRule {
  return {
    enabled: false,
    daily_limit: 0,
    route_limits: {},
    allowed_agent_ids: [],
    allowed_proposal_types: [],
  }
}

function createDefaultSettings(): ProposalAutomationSettings {
  const features = PROPOSAL_FEATURE_KEYS.reduce(
    (acc, feature) => {
      acc[feature] = {
        ...createDefaultFeatureRule(),
        enabled: feature === 'companies',
      }
      return acc
    },
    {} as Record<ProposalFeatureKey, ProposalAutomationFeatureRule>
  )

  return {
    global_daily_limit: 25,
    enforce_policy_scope: true,
    features,
  }
}

function toFeatureKey(value: string | null | undefined): ProposalFeatureKey | null {
  if (!value) return null
  if (PROPOSAL_FEATURE_KEYS.includes(value as ProposalFeatureKey)) {
    return value as ProposalFeatureKey
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function normalizeSettings(rawValue: unknown): ProposalAutomationSettings {
  const defaults = createDefaultSettings()

  if (!isRecord(rawValue)) {
    return defaults
  }

  const normalized: ProposalAutomationSettings = {
    global_daily_limit:
      typeof rawValue.global_daily_limit === 'number'
        ? Math.max(0, Math.floor(rawValue.global_daily_limit))
        : defaults.global_daily_limit,
    enforce_policy_scope:
      typeof rawValue.enforce_policy_scope === 'boolean'
        ? rawValue.enforce_policy_scope
        : defaults.enforce_policy_scope,
    features: { ...defaults.features },
  }

  const rawFeatures = isRecord(rawValue.features) ? rawValue.features : {}
  for (const feature of PROPOSAL_FEATURE_KEYS) {
    const candidate = rawFeatures[feature]
    const defaultRule = defaults.features[feature]
    if (!isRecord(candidate)) {
      continue
    }

    const routeLimits = isRecord(candidate.route_limits)
      ? Object.entries(candidate.route_limits).reduce<Record<string, number>>(
          (limits, [key, value]) => {
            if (key && typeof value === 'number') {
              limits[key] = Math.max(0, Math.floor(value))
            }
            return limits
          },
          {}
        )
      : {}

    normalized.features[feature] = {
      enabled: typeof candidate.enabled === 'boolean' ? candidate.enabled : defaultRule.enabled,
      daily_limit:
        typeof candidate.daily_limit === 'number'
          ? Math.max(0, Math.floor(candidate.daily_limit))
          : defaultRule.daily_limit,
      route_limits: routeLimits,
      allowed_agent_ids: Array.isArray(candidate.allowed_agent_ids)
        ? candidate.allowed_agent_ids.filter(isString)
        : [],
      allowed_proposal_types: Array.isArray(candidate.allowed_proposal_types)
        ? candidate.allowed_proposal_types.filter(isString)
        : [],
    }
  }

  return normalized
}

function getScopeKeyFromFeature(feature: ProposalFeatureKey | null): string | null {
  if (!feature) return null
  switch (feature) {
    case 'contacts':
      return 'contacts'
    case 'projects':
      return 'projects'
    case 'companies':
      return 'companies'
    case 'tasks':
      return 'tasks'
    case 'mails':
      return 'mails'
    case 'calendar':
      return 'calendar'
    case 'notes':
      return 'notes'
    default:
      return null
  }
}

export class ProposalGovernanceService {
  private db = getDatabase()
  private hasAgentPolicyIdColumnPromise: Promise<boolean> | null = null

  async getSettings(userId: string, tenantId: string): Promise<ProposalAutomationSettings> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('key', '=', 'proposal_automation')
      .executeTakeFirst()

    return normalizeSettings(row?.value)
  }

  async updateSettings(
    userId: string,
    tenantId: string,
    partial: unknown
  ): Promise<ProposalAutomationSettings> {
    const normalized = normalizeSettings(partial)

    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('key', '=', 'proposal_automation')
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({
          value: normalized,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await this.db
        .insertInto('user_settings')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          user_id: userId,
          key: 'proposal_automation',
          value: normalized,
          is_encrypted: false,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute()
    }

    return normalized
  }

  async assertCanCreate(input: AssertCanCreateInput): Promise<void> {
    let agent:
      | { id: string; tenant_id: string; status: string; policy_id: string | null }
      | undefined

    const hasPolicyColumn = await this.hasAgentPolicyIdColumn()
    if (hasPolicyColumn) {
      agent = await this.db
        .selectFrom('agent')
        .select(['id', 'tenant_id', 'status', 'policy_id'])
        .where('id', '=', input.agentId)
        .executeTakeFirst()
    } else {
      // Backward-compatible fallback for deployments where `agent.policy_id` is not yet migrated.
      const fallbackAgent = await this.db
        .selectFrom('agent')
        .select(['id', 'tenant_id', 'status'])
        .where('id', '=', input.agentId)
        .executeTakeFirst()

      agent = fallbackAgent
        ? {
            ...fallbackAgent,
            policy_id: null,
          }
        : undefined
    }

    if (!agent || agent.tenant_id !== input.tenantId) {
      throw new OperationError('Agent is not valid for this tenant', 'FORBIDDEN', 403)
    }
    if (agent.status !== 'active') {
      throw new OperationError('Agent must be active to generate proposals', 'FORBIDDEN', 403)
    }

    const settings = await this.getSettings(input.userId, input.tenantId)
    const feature = toFeatureKey(input.sourceFeature)

    // Feature-specific automation checks only apply when a feature is explicitly supplied.
    if (feature) {
      const rule = settings.features[feature] || createDefaultFeatureRule()

      if (!rule.enabled) {
        throw new OperationError(
          `Proposal generation for feature "${feature}" is disabled`,
          'FORBIDDEN',
          403
        )
      }

      if (rule.allowed_agent_ids.length > 0 && !rule.allowed_agent_ids.includes(input.agentId)) {
        throw new OperationError(
          `Agent is not allowed to generate proposals for feature "${feature}"`,
          'FORBIDDEN',
          403
        )
      }

      if (
        rule.allowed_proposal_types.length > 0 &&
        !rule.allowed_proposal_types.includes(input.proposalType)
      ) {
        throw new OperationError(
          `Proposal type "${input.proposalType}" is not allowed for feature "${feature}"`,
          'FORBIDDEN',
          403
        )
      }

      const startOfDay = new Date()
      startOfDay.setUTCHours(0, 0, 0, 0)

      if (settings.global_daily_limit > 0) {
        const globalCount = await this.countProposals({
          tenantId: input.tenantId,
          startOfDay,
        })
        if (globalCount >= settings.global_daily_limit) {
          throw new OperationError('Global daily proposal limit reached', 'RATE_LIMIT', 429)
        }
      }

      if (rule.daily_limit > 0) {
        const featureCount = await this.countProposals({
          tenantId: input.tenantId,
          feature,
          startOfDay,
        })
        if (featureCount >= rule.daily_limit) {
          throw new OperationError(
            `Daily proposal limit reached for feature "${feature}"`,
            'RATE_LIMIT',
            429
          )
        }
      }

      if (input.sourceRoute) {
        const routeLimit = rule.route_limits[input.sourceRoute] ?? 0
        if (routeLimit > 0) {
          const routeCount = await this.countProposals({
            tenantId: input.tenantId,
            feature,
            route: input.sourceRoute,
            startOfDay,
          })
          if (routeCount >= routeLimit) {
            throw new OperationError(
              `Daily proposal limit reached for route "${input.sourceRoute}"`,
              'RATE_LIMIT',
              429
            )
          }
        }
      }
    }

    if (!settings.enforce_policy_scope || !agent.policy_id) {
      return
    }

    const policy = await this.db
      .selectFrom('ai_policy')
      .select(['id', 'data_scope'])
      .where('id', '=', agent.policy_id)
      .executeTakeFirst()

    const dataScope = (policy?.data_scope || {}) as Record<string, unknown>
    const scopeKey = getScopeKeyFromFeature(feature)
    if (scopeKey) {
      this.assertScopeAllows(
        dataScope,
        scopeKey,
        input.sourceEntityId || input.contactId || input.projectId || null,
        feature || scopeKey
      )
    }

    if (input.contactId) {
      this.assertScopeAllows(dataScope, 'contacts', input.contactId, 'contacts')
    }
    if (input.projectId) {
      this.assertScopeAllows(dataScope, 'projects', input.projectId, 'projects')
    }
    if (input.sourceEntityType && input.sourceEntityId) {
      const keyMap: Record<string, string> = {
        person: 'contacts',
        contact: 'contacts',
        project: 'projects',
        company: 'companies',
        task: 'tasks',
        mail: 'mails',
        email: 'mails',
        calendar_event: 'calendar',
        note: 'notes',
      }
      const mapped = keyMap[input.sourceEntityType]
      if (mapped) {
        this.assertScopeAllows(dataScope, mapped, input.sourceEntityId, mapped)
      }
    }
  }

  private assertScopeAllows(
    dataScope: Record<string, unknown>,
    scopeKey: string,
    entityId: string | null,
    label: string
  ) {
    const allowed = Array.isArray(dataScope[scopeKey])
      ? (dataScope[scopeKey] as unknown[]).filter(
          (v): v is string => typeof v === 'string' && v.length > 0
        )
      : []

    if (allowed.length === 0) {
      return
    }

    if (!entityId || !allowed.includes(entityId)) {
      throw new OperationError(
        `Agent policy does not allow access to ${label} data for this proposal`,
        'FORBIDDEN',
        403
      )
    }
  }

  private async countProposals(input: {
    tenantId: string
    startOfDay: Date
    feature?: string
    route?: string
  }): Promise<number> {
    let query = this.db
      .selectFrom('ai_proposal')
      .select((eb) => eb.fn.count<number>('id').as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('created_at', '>=', input.startOfDay)

    if (input.feature) {
      query = query.where(sql<boolean>`performance_metrics->>'source_feature' = ${input.feature}`)
    }

    if (input.route) {
      query = query.where(sql<boolean>`performance_metrics->>'source_route' = ${input.route}`)
    }

    const row = await query.executeTakeFirst()
    return Number(row?.count || 0)
  }

  private async hasAgentPolicyIdColumn(): Promise<boolean> {
    if (!this.hasAgentPolicyIdColumnPromise) {
      this.hasAgentPolicyIdColumnPromise = (async () => {
        const result = await sql<{ exists: boolean }>`
          SELECT EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'agent'
              AND column_name = 'policy_id'
          ) AS exists
        `.execute(this.db)

        return Boolean(result.rows[0]?.exists)
      })()
    }

    return this.hasAgentPolicyIdColumnPromise
  }
}

export const proposalGovernanceService = new ProposalGovernanceService()
