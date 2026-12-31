import crypto from 'crypto'
import { getDatabase, type Database } from '../config/database'
import type { Kysely } from 'kysely'
import { preparedFeedService } from './PreparedFeedService'
import type { RequestActorContext } from './logging/types'
import { resolveMutationContext } from './logging/types'
import { auditLogService } from './logging/AuditLogService'
import { ValidationError } from '../utils/errors'

type AutonomyMode = 'off' | 'propose' | 'auto'

export interface RuntimeAutonomySettings {
  mode: AutonomyMode
  max_items_per_tick: number
  tick_interval_sec: number
}

export interface RuntimeValidationGate {
  key: string
  ok: boolean
  level: 'gate' | 'warning'
  message: string
}

export interface EffectiveRuntimeConfig {
  version: 'v1'
  tenant_id: string
  hat_id: string
  autonomy: RuntimeAutonomySettings
  agent: {
    agent_id: string | null
    name: string | null
    role: string | null
    team: string[]
  }
  model: {
    provider: string | null
    model: string | null
    temperature: number | null
    max_output_tokens: number | null
  }
  policy: {
    policy_id: string | null
    allowed_tools: string[]
    data_scope: Record<string, unknown>
    approval_rules: Record<string, unknown>
    rate_limits: Record<string, unknown>
  }
  prompt: {
    system_base: string
    hat_fragment: string
    agent_fragment: string
    injections: Array<{
      id: string
      type: string
      title: string
      content: string
      created_at: string
    }>
  }
  integrations: {
    email: { available: boolean; accounts: number }
    calendar: { available: boolean; accounts: number }
  }
}

export interface SaveRuntimeBindingsInput {
  hat_id: string
  agent_id?: string | null
  autonomy?: Partial<RuntimeAutonomySettings>
  policy?: {
    policy_id?: string | null
    name?: string | null
    allowed_tools?: string[]
    data_scope?: Record<string, unknown>
    approval_rules?: Record<string, unknown>
    rate_limits?: Record<string, unknown>
  }
  model?: {
    provider?: string | null
    model?: string | null
    temperature?: number | null
    max_output_tokens?: number | null
  }
}

export interface RuntimeBindingHistoryItem {
  id: string
  trace_id: string
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  source: string
  status: 'success' | 'conflict' | 'failed'
  created_at: string
  changed_fields: string[]
  patch: Record<string, unknown>
}

const USER_SETTINGS_KEY = 'autonomy_runtime_v1'
const DEFAULT_AUTONOMY_ALLOWED_TOOLS = ['tasks.create', 'tasks.update', 'proposals.execute']

function normalizeAllowedTools(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (raw && typeof raw === 'object') {
    const source = raw as Record<string, unknown>
    return Object.entries(source)
      .filter(([, value]) => value === true || value === 1 || value === 'true')
      .map(([key]) => String(key).trim())
      .filter(Boolean)
  }
  return []
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function toHash(value: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function normalizeAutonomySettings(raw: unknown): RuntimeAutonomySettings {
  const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const modeRaw = row.mode
  const mode: AutonomyMode =
    modeRaw === 'propose' || modeRaw === 'auto' || modeRaw === 'off' ? modeRaw : 'off'
  const maxItems = Number(row.max_items_per_tick ?? 20)
  const tickSec = Number(row.tick_interval_sec ?? 60)
  return {
    mode,
    max_items_per_tick: Number.isFinite(maxItems) ? Math.max(1, Math.min(200, maxItems)) : 20,
    tick_interval_sec: Number.isFinite(tickSec) ? Math.max(10, Math.min(3600, tickSec)) : 60,
  }
}

export class AutonomyRuntimeService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private toBindingAuditSnapshot(config: EffectiveRuntimeConfig): Record<string, unknown> {
    return {
      hat_id: config.hat_id,
      autonomy: config.autonomy,
      agent: {
        agent_id: config.agent.agent_id,
        role: config.agent.role,
      },
      model: config.model,
      policy: {
        policy_id: config.policy.policy_id,
        allowed_tools: config.policy.allowed_tools,
        data_scope: config.policy.data_scope,
        approval_rules: config.policy.approval_rules,
        rate_limits: config.policy.rate_limits,
      },
      integrations: config.integrations,
    }
  }

  private async logBindingMutation(input: {
    tenantId: string
    hatId: string
    actorContext?: RequestActorContext
    before: EffectiveRuntimeConfig | null
    after: EffectiveRuntimeConfig
  }): Promise<void> {
    const beforeSnapshot = input.before ? this.toBindingAuditSnapshot(input.before) : null
    const afterSnapshot = this.toBindingAuditSnapshot(input.after)

    if (beforeSnapshot && stableStringify(beforeSnapshot) === stableStringify(afterSnapshot)) {
      return
    }

    const mutationContext = resolveMutationContext(input.tenantId, input.actorContext)
    const op = beforeSnapshot ? 'U' : 'I'
    const action = beforeSnapshot ? 'update' : 'create'

    try {
      await auditLogService.logMutation(this.db, mutationContext, {
        action,
        entityType: 'runtime_bindings',
        entityId: input.hatId,
        parentEntityType: 'hat',
        parentEntityId: input.hatId,
        status: 'success',
        revisions: [
          {
            tableName: 'runtime_bindings',
            recordPk: input.hatId,
            op,
            before: beforeSnapshot,
            after: afterSnapshot,
          },
        ],
      })
    } catch (error) {
      console.warn('[AutonomyRuntimeService] Failed to write runtime binding audit', {
        tenantId: input.tenantId,
        hatId: input.hatId,
        error,
      })
    }
  }

  async getAutonomyMap(input: {
    tenantId: string
    userId: string
  }): Promise<Record<string, RuntimeAutonomySettings>> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()
    const value = row?.value
    if (!value || typeof value !== 'object') {
      return {}
    }
    const map: Record<string, RuntimeAutonomySettings> = {}
    for (const [hatId, config] of Object.entries(value as Record<string, unknown>)) {
      map[hatId] = normalizeAutonomySettings(config)
    }
    return map
  }

  async upsertAutonomyMap(input: {
    tenantId: string
    userId: string
    map: Record<string, RuntimeAutonomySettings>
  }): Promise<void> {
    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({
          value: input.map as any,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }

    await this.db
      .insertInto('user_settings')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        key: USER_SETTINGS_KEY,
        value: input.map as any,
        is_encrypted: false,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()
  }

  async saveBindings(input: {
    tenantId: string
    userId: string
    payload: SaveRuntimeBindingsInput
    actorContext?: RequestActorContext
  }): Promise<{ effective_config: EffectiveRuntimeConfig; config_hash: string }> {
    const { tenantId, userId, payload } = input
    const hatId = payload.hat_id
    const beforeConfig = await this.resolveEffectiveConfig({
      tenantId,
      userId,
      hatId,
    }).catch(() => null)
    let effectiveAgentId: string | null | undefined = payload.agent_id

    if (typeof effectiveAgentId !== 'undefined') {
      await this.db
        .updateTable('hat_agent_overlay')
        .set({
          enabled: false,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('hat_id', '=', hatId)
        .execute()

      if (effectiveAgentId) {
        const existing = await this.db
          .selectFrom('hat_agent_overlay')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('hat_id', '=', hatId)
          .where('agent_id', '=', effectiveAgentId)
          .executeTakeFirst()

        if (existing) {
          await this.db
            .updateTable('hat_agent_overlay')
            .set({ enabled: true, updated_at: new Date() })
            .where('id', '=', existing.id)
            .execute()
        } else {
          await this.db
            .insertInto('hat_agent_overlay')
            .values({
              id: crypto.randomUUID(),
              tenant_id: tenantId,
              hat_id: hatId,
              agent_id: effectiveAgentId,
              enabled: true,
              overlay_prompt_fragment: null,
              routing_overrides_json: {},
              created_at: new Date(),
              updated_at: new Date(),
            })
            .execute()
        }
      }
    }

    if (payload.autonomy) {
      const map = await this.getAutonomyMap({ tenantId, userId })
      map[hatId] = normalizeAutonomySettings({
        ...(map[hatId] ?? normalizeAutonomySettings(null)),
        ...payload.autonomy,
      })
      await this.upsertAutonomyMap({ tenantId, userId, map })
    }

    if (payload.policy && effectiveAgentId !== null) {
      let policyId = payload.policy.policy_id ?? null
      const normalizedAllowedTools = normalizeAllowedTools(payload.policy.allowed_tools)
      const allowedToolsForWrite =
        normalizedAllowedTools.length > 0 ? normalizedAllowedTools : DEFAULT_AUTONOMY_ALLOWED_TOOLS
      if (!policyId) {
        const inserted = await this.db
          .insertInto('ai_policy')
          .values({
            id: crypto.randomUUID(),
            tenant_id: tenantId,
            name:
              payload.policy.name?.trim() ||
              `Autonomy policy ${new Date().toISOString().slice(0, 10)}`,
            description: 'Autonomy runtime policy',
            allowed_tools: allowedToolsForWrite as any,
            data_scope: (payload.policy.data_scope ?? {}) as any,
            approval_rules: (payload.policy.approval_rules ?? {}) as any,
            rate_limits: (payload.policy.rate_limits ?? {}) as any,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returning(['id'])
          .executeTakeFirstOrThrow()
        policyId = inserted.id
      } else {
        const patch: Record<string, unknown> = {
          updated_at: new Date(),
        }
        if (payload.policy.name !== undefined) patch.name = payload.policy.name
        if (payload.policy.allowed_tools !== undefined) {
          patch.allowed_tools = allowedToolsForWrite as any
        }
        if (payload.policy.data_scope !== undefined)
          patch.data_scope = payload.policy.data_scope as any
        if (payload.policy.approval_rules !== undefined) {
          patch.approval_rules = payload.policy.approval_rules as any
        }
        if (payload.policy.rate_limits !== undefined) {
          patch.rate_limits = payload.policy.rate_limits as any
        }
        await this.db
          .updateTable('ai_policy')
          .set(patch as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', policyId)
          .execute()
      }

      if (effectiveAgentId) {
        await this.db
          .updateTable('agent')
          .set({
            policy_id: policyId,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', effectiveAgentId)
          .execute()
      }
    }

    if (payload.model && effectiveAgentId) {
      const existing = await this.db
        .selectFrom('agent_model_config')
        .select(['provider', 'model', 'temperature', 'max_tokens', 'json_mode'])
        .where('agent_id', '=', effectiveAgentId)
        .executeTakeFirst()

      if (payload.model.provider === null || payload.model.model === null) {
        await this.db
          .deleteFrom('agent_model_config')
          .where('agent_id', '=', effectiveAgentId)
          .execute()
      } else {
        const provider = payload.model.provider ?? existing?.provider
        const model = payload.model.model ?? existing?.model
        if (!provider || !model) {
          throw new ValidationError(
            'Provider and model are required when creating an agent model override'
          )
        }

        const patch = {
          provider,
          model,
          temperature:
            payload.model.temperature === undefined
              ? (existing?.temperature ?? null)
              : payload.model.temperature,
          max_tokens:
            payload.model.max_output_tokens === undefined
              ? (existing?.max_tokens ?? null)
              : payload.model.max_output_tokens,
          json_mode: existing?.json_mode ?? false,
          updated_at: new Date(),
        }
        if (existing) {
          await this.db
            .updateTable('agent_model_config')
            .set(patch)
            .where('agent_id', '=', effectiveAgentId)
            .execute()
        } else {
          await this.db
            .insertInto('agent_model_config')
            .values({
              agent_id: effectiveAgentId,
              ...patch,
            })
            .execute()
        }
      }
    }

    const recomputed = await this.recomputeEffectiveConfig({
      tenantId,
      userId,
      hatId,
    })
    await this.logBindingMutation({
      tenantId,
      hatId,
      actorContext: input.actorContext,
      before: beforeConfig,
      after: recomputed.effective_config,
    })
    return recomputed
  }

  async listBindingHistory(input: {
    tenantId: string
    hatId: string
    limit?: number
  }): Promise<{ items: RuntimeBindingHistoryItem[] }> {
    const limit = Math.max(1, Math.min(50, input.limit ?? 20))

    const activities = await this.db
      .selectFrom('audit_activity')
      .select(['id', 'trace_id', 'actor_type', 'actor_id', 'source', 'status', 'created_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('entity_type', '=', 'runtime_bindings')
      .where('entity_id', '=', input.hatId)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()

    if (activities.length === 0) {
      return { items: [] }
    }

    const activityIds = activities.map((row) => row.id)
    const revisions = await this.db
      .selectFrom('audit_revisions')
      .select(['activity_id', 'changed_fields', 'patch', 'created_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('table_name', '=', 'runtime_bindings')
      .where('activity_id', 'in', activityIds)
      .orderBy('created_at', 'desc')
      .execute()

    const revisionByActivityId = new Map<
      string,
      { changed_fields: string[]; patch: Record<string, unknown> }
    >()
    for (const row of revisions) {
      if (!revisionByActivityId.has(row.activity_id)) {
        revisionByActivityId.set(row.activity_id, {
          changed_fields: Array.isArray(row.changed_fields)
            ? row.changed_fields.map((item) => String(item))
            : [],
          patch:
            row.patch && typeof row.patch === 'object'
              ? (row.patch as Record<string, unknown>)
              : {},
        })
      }
    }

    return {
      items: activities.map((activity) => {
        const revision = revisionByActivityId.get(activity.id)
        return {
          id: activity.id,
          trace_id: activity.trace_id,
          actor_type: activity.actor_type,
          actor_id: activity.actor_id,
          source: activity.source,
          status: activity.status,
          created_at: activity.created_at.toISOString(),
          changed_fields: revision?.changed_fields ?? [],
          patch: revision?.patch ?? {},
        }
      }),
    }
  }

  async recomputeEffectiveConfig(input: {
    tenantId: string
    userId: string
    hatId: string
  }): Promise<{ effective_config: EffectiveRuntimeConfig; config_hash: string }> {
    const effective = await this.resolveEffectiveConfig(input)
    const stable = {
      ...effective,
      prompt: {
        ...effective.prompt,
        injections: effective.prompt.injections.map((row) => ({
          id: row.id,
          type: row.type,
          title: row.title,
          content: row.content,
        })),
      },
    }
    const configHash = toHash(stable)

    await this.db
      .insertInto('hat_runtime_cache')
      .values({
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        config_hash: configHash,
        config_json: effective as any,
        source_versions: {
          refreshed_at: new Date().toISOString(),
          hat_id: input.hatId,
          user_id: input.userId,
        } as any,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'hat_id']).doUpdateSet({
          config_hash: configHash,
          config_json: effective as any,
          source_versions: {
            refreshed_at: new Date().toISOString(),
            hat_id: input.hatId,
            user_id: input.userId,
          } as any,
          updated_at: new Date(),
        })
      )
      .execute()

    return {
      effective_config: effective,
      config_hash: configHash,
    }
  }

  async resolveEffectiveConfig(input: {
    tenantId: string
    userId: string
    hatId: string
  }): Promise<EffectiveRuntimeConfig> {
    const [hat, overlays, agents, autonomyMap, injections, integrationAccounts] = await Promise.all(
      [
        this.db
          .selectFrom('hats')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.hatId)
          .executeTakeFirst(),
        this.db
          .selectFrom('hat_agent_overlay')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('hat_id', '=', input.hatId)
          .where('enabled', '=', true)
          .orderBy('updated_at', 'desc')
          .execute(),
        this.db
          .selectFrom('agent')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('status', '=', 'active')
          .execute(),
        this.getAutonomyMap({ tenantId: input.tenantId, userId: input.userId }),
        this.db
          .selectFrom('hat_injection_cache')
          .select(['id', 'injection_json', 'created_at'])
          .where('tenant_id', '=', input.tenantId)
          .where('hat_id', '=', input.hatId)
          .orderBy('created_at', 'desc')
          .limit(6)
          .execute()
          .catch(() => []),
        this.db
          .selectFrom('integration_account')
          .select(['id', 'provider', 'enabled_products', 'status'])
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('status', '=', 'active')
          .execute(),
      ]
    )

    const selectedAgentId =
      overlays[0]?.agent_id ?? agents.find((agent) => agent.hat_id === input.hatId)?.id ?? null
    const selectedAgent = selectedAgentId
      ? agents.find((agent) => agent.id === selectedAgentId)
      : null

    const [modelConfig, policy, teamMembers] = selectedAgent
      ? await Promise.all([
          this.db
            .selectFrom('agent_model_config')
            .selectAll()
            .where('agent_id', '=', selectedAgent.id)
            .executeTakeFirst(),
          selectedAgent.policy_id
            ? this.db
                .selectFrom('ai_policy')
                .selectAll()
                .where('tenant_id', '=', input.tenantId)
                .where('id', '=', selectedAgent.policy_id)
                .executeTakeFirst()
            : Promise.resolve(null),
          this.db
            .selectFrom('agent_team_membership')
            .innerJoin('agent', 'agent.id', 'agent_team_membership.agent_id')
            .select(['agent.id', 'agent.name'])
            .where('agent.tenant_id', '=', input.tenantId)
            .where('agent_team_membership.is_enabled', '=', true)
            .orderBy('agent_team_membership.sort_order', 'asc')
            .limit(8)
            .execute(),
        ])
      : [null, null, []]

    const autonomy = autonomyMap[input.hatId] ?? normalizeAutonomySettings({})
    const accountProducts = integrationAccounts.map((row) =>
      row.enabled_products && typeof row.enabled_products === 'object'
        ? (row.enabled_products as Record<string, unknown>)
        : {}
    )
    const emailAvailable = accountProducts.some((item) => Boolean(item.email))
    const calendarAvailable = accountProducts.some((item) => Boolean(item.calendar))
    const rawAllowedTools = normalizeAllowedTools(policy?.allowed_tools)
    const isDefaultPolicy = (policy?.name ?? '').trim().toLowerCase() === 'default policy'
    const resolvedAllowedTools =
      rawAllowedTools.length > 0
        ? rawAllowedTools
        : isDefaultPolicy
          ? DEFAULT_AUTONOMY_ALLOWED_TOOLS
          : []

    const mappedInjections = injections.map((row) => {
      const injection = row.injection_json as Record<string, unknown>
      const title =
        (injection?.hat as Record<string, unknown> | undefined)?.name ||
        (injection?.meta as Record<string, unknown> | undefined)?.summary ||
        'Injection'
      const content =
        (injection?.context_pack as Record<string, unknown> | undefined)?.compact_summary ||
        (injection?.prompt_fragment as string | undefined) ||
        ''
      return {
        id: row.id,
        type: 'hat_injection_cache',
        title: String(title),
        content: String(content),
        created_at: row.created_at.toISOString(),
      }
    })

    return {
      version: 'v1',
      tenant_id: input.tenantId,
      hat_id: input.hatId,
      autonomy,
      agent: {
        agent_id: selectedAgent?.id ?? null,
        name: selectedAgent?.name ?? null,
        role: selectedAgent?.role_name ?? selectedAgent?.role ?? null,
        team: teamMembers.map((row) => row.name),
      },
      model: {
        provider: modelConfig?.provider ?? null,
        model: modelConfig?.model ?? null,
        temperature: modelConfig?.temperature ?? null,
        max_output_tokens: modelConfig?.max_tokens ?? null,
      },
      policy: {
        policy_id: policy?.id ?? null,
        allowed_tools: resolvedAllowedTools,
        data_scope:
          policy?.data_scope && typeof policy.data_scope === 'object'
            ? (policy.data_scope as Record<string, unknown>)
            : {},
        approval_rules:
          policy?.approval_rules && typeof policy.approval_rules === 'object'
            ? (policy.approval_rules as Record<string, unknown>)
            : {},
        rate_limits:
          policy?.rate_limits && typeof policy.rate_limits === 'object'
            ? (policy.rate_limits as Record<string, unknown>)
            : {},
      },
      prompt: {
        system_base: selectedAgent?.prompt_fragment ?? '',
        hat_fragment: hat?.prompt_fragment ?? '',
        agent_fragment: overlays[0]?.overlay_prompt_fragment ?? '',
        injections: mappedInjections,
      },
      integrations: {
        email: { available: emailAvailable, accounts: emailAvailable ? 1 : 0 },
        calendar: { available: calendarAvailable, accounts: calendarAvailable ? 1 : 0 },
      },
    }
  }

  async validateEffectiveConfig(input: {
    tenantId: string
    userId: string
    hatId: string
  }): Promise<{ ok: boolean; gates: RuntimeValidationGate[]; warnings: RuntimeValidationGate[] }> {
    const { effective_config } = await this.recomputeEffectiveConfig(input)
    const gates: RuntimeValidationGate[] = []
    const warnings: RuntimeValidationGate[] = []

    const add = (
      key: string,
      ok: boolean,
      messageWhenOk: string,
      messageWhenFail: string,
      level: RuntimeValidationGate['level'] = 'gate'
    ) => {
      const row: RuntimeValidationGate = {
        key,
        ok,
        message: ok ? messageWhenOk : messageWhenFail,
        level,
      }
      if (level === 'warning') {
        warnings.push(row)
      } else {
        gates.push(row)
      }
    }

    add(
      'agent_assigned',
      Boolean(effective_config.agent.agent_id),
      'Agent assignment is valid.',
      'No agent assigned to this hat.'
    )
    add(
      'model_configured',
      Boolean(effective_config.model.model),
      'Model configuration is valid.',
      'No model configuration found.'
    )
    add(
      'policy_allowed_tools',
      effective_config.policy.allowed_tools.length > 0,
      `Policy tool allowlist is valid (${effective_config.policy.allowed_tools.length} tools).`,
      'Policy allowed_tools is empty.'
    )
    add(
      'integration_email_or_calendar',
      effective_config.integrations.email.available ||
        effective_config.integrations.calendar.available,
      'At least one required integration is available.',
      'No active email/calendar integration for this user.'
    )

    let compileError: string | null = null
    try {
      await preparedFeedService.compile({
        tenantId: input.tenantId,
        userId: input.userId,
        hatId: input.hatId,
        limit: 120,
      })
    } catch (error) {
      compileError = error instanceof Error ? error.message : String(error)
    }

    try {
      const freshWindowMinutes = 180
      const freshSince = new Date(Date.now() - freshWindowMinutes * 60 * 1000)
      const feedRow = await this.db
        .selectFrom('prepared_feed_item')
        .select(['prepared_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('hat_id', '=', input.hatId)
        .where('state', '=', 'ready')
        .where('prepared_at', '>=', freshSince)
        .orderBy('prepared_at', 'desc')
        .limit(1)
        .executeTakeFirst()

      add(
        'feed_fresh',
        Boolean(feedRow),
        'Prepared feed is fresh for this hat.',
        compileError
          ? `Prepared feed compile failed: ${compileError}`
          : `Prepared feed is empty/stale for this hat (need at least one item in last ${freshWindowMinutes} min).`
      )
    } catch {
      add(
        'feed_fresh',
        false,
        'Prepared feed is available.',
        'Prepared feed tables unavailable. Run autonomy runtime migration and feed compiler first.'
      )
    }

    if (effective_config.autonomy.mode === 'auto') {
      const approvalRules = effective_config.policy.approval_rules
      const hasDefault = Object.prototype.hasOwnProperty.call(approvalRules, 'default')
      add(
        'auto_mode_approval_rules',
        hasDefault,
        'Auto-mode approval default is configured.',
        'Autonomy mode is auto but policy approval_rules.default is missing.',
        hasDefault ? 'warning' : 'gate'
      )
    }
    return {
      ok: gates.every((item) => item.ok),
      gates,
      warnings,
    }
  }
}

export const autonomyRuntimeService = new AutonomyRuntimeService()
