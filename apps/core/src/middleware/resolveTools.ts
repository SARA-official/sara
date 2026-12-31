import { z } from 'zod'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { getEffectivePolicyForPrincipal } from '../coreengine/registry/teamRegistry'
import { loadToolDefinitions, getTier1ToolKeys } from '../tools/catalog'
import { normalizeLegacyToolName } from '../ai-employees/canonical/tools/legacy-tool-names'

const DEFAULT_CONFIDENCE_THRESHOLD = 0.15
const DEFAULT_AMBIGUITY_GAP = 0.05
const DEFAULT_MIN_STRONG_RANK = 0.2
const DEFAULT_MAX_INJECTION_COUNT = 3
const DEFAULT_MAX_SCHEMA_BYTES = 20_000

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) {
    return fallback
  }
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function intFromEnv(name: string, fallback: number): number {
  return Math.max(1, Math.floor(numberFromEnv(name, fallback)))
}

const CONFIDENCE_THRESHOLD = numberFromEnv(
  'TOOL_ROUTER_CONFIDENCE_THRESHOLD',
  DEFAULT_CONFIDENCE_THRESHOLD
)
const AMBIGUITY_GAP = numberFromEnv('TOOL_ROUTER_AMBIGUITY_GAP', DEFAULT_AMBIGUITY_GAP)
const MIN_STRONG_RANK = numberFromEnv('TOOL_ROUTER_MIN_STRONG_RANK', DEFAULT_MIN_STRONG_RANK)
const MAX_INJECTION_COUNT = intFromEnv(
  'TOOL_ROUTER_MAX_INJECTION_COUNT',
  DEFAULT_MAX_INJECTION_COUNT
)
const MAX_SCHEMA_BYTES = intFromEnv('TOOL_ROUTER_MAX_SCHEMA_BYTES', DEFAULT_MAX_SCHEMA_BYTES)

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type ToolResolveMode = 'talk' | 'command'

export interface ToolResolveInput {
  request_id: string
  tenant_id: string
  principal_type: 'human' | 'agent' | 'system'
  principal_id: string
  hat_id?: string | null
  mode: ToolResolveMode
  source: 'chat' | 'ui' | 'automation' | 'agent'
  user_query: string
  route?: string | null
  ui_intent?: string | null
  selected_entity?: Record<string, unknown> | null
  last_system_action_type?: string | null
}

export interface InjectedTool {
  tool_key: string
  display_name: string
  description: string
  tier: 'tier1' | 'tier2'
  risk_level: 'read_only' | 'mutation' | 'destructive'
  intent_family: string
  schema_json: unknown | null
  schema_stub: boolean
  rank: number
  why: string[]
}

export interface ToolCandidateLog {
  tool_key: string
  rank_en: number
  rank_de: number
  rank: number
  effective_rank: number
  reasons: string[]
  accepted: boolean
}

export interface ToolResolveResult {
  normalized_query: string
  tier1_tools: InjectedTool[]
  tier2_tools: InjectedTool[]
  injected_tools: InjectedTool[]
  candidates: ToolCandidateLog[]
  accepted: ToolCandidateLog[]
  active_capabilities_manual: string
  latency_ms_total: number
  latency_ms_fts: number
}

interface Tier2CandidateRow {
  tool_key: string
  display_name: string
  description: string
  tier_default: 'tier1' | 'tier2'
  risk_level: 'read_only' | 'mutation' | 'destructive'
  intent_family: string
  keywords: string[]
  negative_keywords: string[]
  schema_json: unknown
  requires: Record<string, unknown> | null
  rank_en: number
  rank_de: number
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function routeBoost(intentFamily: string, route?: string | null): number {
  if (!route) {
    return 0
  }

  const routeNorm = normalizeText(route)
  if (
    routeNorm === 'inbox' &&
    (intentFamily.startsWith('email.') || intentFamily.startsWith('message.'))
  ) {
    return 0.08
  }
  if (
    routeNorm === 'employees' &&
    (intentFamily.startsWith('team.') || intentFamily.startsWith('policy.'))
  ) {
    return 0.08
  }
  if (routeNorm === 'tasks' && intentFamily.startsWith('tasks.')) {
    return 0.08
  }
  if (routeNorm === 'calendar' && intentFamily.startsWith('calendar.')) {
    return 0.08
  }
  return 0
}

function includesNegativeKeyword(query: string, negatives: string[]): boolean {
  for (const item of negatives) {
    const normalized = normalizeText(item)
    if (normalized && query.includes(normalized)) {
      return true
    }
  }
  return false
}

function isUuid(value: string | null | undefined): value is string {
  return !!value && UUID_REGEX.test(value)
}

async function fetchTier2Candidates(
  normalizedQuery: string,
  tenantId?: string
): Promise<Tier2CandidateRow[]> {
  if (!normalizedQuery) {
    return []
  }

  const result = await (getDatabase() as any).executeQuery({
    sql: `
      SELECT
        tool_key,
        display_name,
        description,
        tier_default,
        risk_level,
        intent_family,
        keywords,
        negative_keywords,
        schema_json,
        requires,
        ts_rank(search_vector, plainto_tsquery('english', $1)) AS rank_en,
        ts_rank(search_vector, plainto_tsquery('german', $1)) AS rank_de
      FROM tool_catalog
      WHERE status = 'active'
        AND tier_default = 'tier2'
        AND (tenant_id IS NULL OR tenant_id = $2::uuid)
        AND search_vector @@ (plainto_tsquery('english', $1) || plainto_tsquery('german', $1))
      ORDER BY GREATEST(
        ts_rank(search_vector, plainto_tsquery('english', $1)),
        ts_rank(search_vector, plainto_tsquery('german', $1))
      ) DESC
      LIMIT 8
    `,
    parameters: [normalizedQuery, tenantId ?? null],
  })

  return result.rows.map((row) => {
    const typed = row as Record<string, unknown>
    return {
      tool_key: String(typed.tool_key),
      display_name: String(typed.display_name),
      description: String(typed.description),
      tier_default: 'tier2',
      risk_level: String(typed.risk_level) as 'read_only' | 'mutation' | 'destructive',
      intent_family: String(typed.intent_family),
      keywords: Array.isArray(typed.keywords) ? (typed.keywords as string[]) : [],
      negative_keywords: Array.isArray(typed.negative_keywords)
        ? (typed.negative_keywords as string[])
        : [],
      schema_json: typed.schema_json ?? null,
      requires:
        typed.requires && typeof typed.requires === 'object'
          ? (typed.requires as Record<string, unknown>)
          : null,
      rank_en: Number(typed.rank_en ?? 0),
      rank_de: Number(typed.rank_de ?? 0),
    }
  })
}

async function fetchHealthMap(
  tenantId: string,
  toolKeys: string[]
): Promise<Map<string, 'ok' | 'degraded' | 'down'>> {
  if (!toolKeys.length) {
    return new Map()
  }

  const rows = await getDatabase()
    .selectFrom('tool_health')
    .select(['tool_key', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('tool_key', 'in', toolKeys)
    .execute()

  return new Map(rows.map((row) => [row.tool_key, row.status]))
}

async function fetchConnectorProviders(tenantId: string): Promise<Set<string>> {
  const rows = await getDatabase()
    .selectFrom('integration_account')
    .select(['provider'])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .execute()
  return new Set(rows.map((row) => row.provider))
}

async function getAgentAllowedTools(input: {
  tenantId: string
  principalType: 'human' | 'agent' | 'system'
  principalId: string
  hatId?: string | null
}): Promise<{ allAllowed: boolean; allowed: Set<string>; reason?: string }> {
  if (input.principalType !== 'agent') {
    return { allAllowed: true, allowed: new Set() }
  }

  const effectivePolicy = await getEffectivePolicyForPrincipal({
    tenantId: input.tenantId,
    principalType: 'agent',
    principalId: input.principalId,
    hatId: input.hatId ?? null,
  })

  if (!effectivePolicy) {
    return { allAllowed: false, allowed: new Set(), reason: 'policy_denied' }
  }

  const policy = await getDatabase()
    .selectFrom('ai_policy')
    .select(['allowed_tools'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', effectivePolicy.id)
    .executeTakeFirst()

  const allowedTools = Array.isArray(policy?.allowed_tools) ? policy.allowed_tools : []
  if (allowedTools.length === 0) {
    return { allAllowed: true, allowed: new Set() }
  }

  const asSet = new Set(allowedTools.map((item) => normalizeLegacyToolName(String(item))))
  if (asSet.has('*')) {
    return { allAllowed: true, allowed: new Set() }
  }

  return { allAllowed: false, allowed: asSet }
}

function buildActiveCapabilitiesManual(input: {
  mode: ToolResolveMode
  tier1: InjectedTool[]
  tier2: InjectedTool[]
}): string {
  const lines: string[] = []
  lines.push('ACTIVE CAPABILITIES')
  lines.push(`MODE: ${input.mode.toUpperCase()}`)
  lines.push('')
  lines.push('Tier 1 (always available in this mode):')
  for (const tool of input.tier1) {
    lines.push(`- ${tool.tool_key}: ${tool.description}`)
  }
  lines.push('')
  lines.push('Tier 2 (context-injected for this request):')
  if (input.tier2.length === 0) {
    lines.push('- none')
  } else {
    for (const tool of input.tier2) {
      lines.push(`- ${tool.tool_key}: ${tool.description}`)
    }
  }
  lines.push('')
  lines.push('Rules:')
  lines.push('- Do not claim capabilities not listed here.')
  lines.push('- If a needed tool is missing, call search_tools.')
  lines.push('- Mutations must go through coreengine_execute_intent in command mode.')
  return lines.join('\n')
}

async function writeRouterLog(input: {
  requestId: string
  tenantId: string
  principalType: 'human' | 'agent' | 'system'
  principalId: string
  hatId?: string | null
  route?: string | null
  userQuery: string
  userQueryRaw: string
  signals: Record<string, unknown>
  candidates: ToolCandidateLog[]
  accepted: ToolCandidateLog[]
  injectedTools: string[]
  latencyMsTotal: number
  latencyMsFts: number
}) {
  try {
    await getDatabase()
      .insertInto('router_logs')
      .values({
        id: crypto.randomUUID(),
        request_id: isUuid(input.requestId) ? input.requestId : crypto.randomUUID(),
        tenant_id: input.tenantId,
        principal_type: input.principalType,
        principal_id: isUuid(input.principalId) ? input.principalId : null,
        hat_id: isUuid(input.hatId ?? null) ? (input.hatId as string) : null,
        route: input.route ?? null,
        user_query: input.userQuery,
        user_query_raw: input.userQueryRaw,
        signals: sql`${JSON.stringify(input.signals)}::jsonb`,
        candidates: sql`${JSON.stringify(input.candidates)}::jsonb`,
        accepted: sql`${JSON.stringify(input.accepted)}::jsonb`,
        injected_tools: input.injectedTools,
        tool_used: null,
        latency_ms_total: Math.round(input.latencyMsTotal),
        latency_ms_fts: Math.round(input.latencyMsFts),
        created_at: new Date(),
      })
      .execute()
  } catch (error) {
    console.warn('[ToolRouter] Failed to persist router log', { error })
  }
}

export async function resolveInjectedTools(input: ToolResolveInput): Promise<ToolResolveResult> {
  const startAt = performance.now()
  const normalizedQuery = normalizeText(input.user_query)

  const toolDefs = loadToolDefinitions()
  const toolDefsByKey = new Map(toolDefs.map((tool) => [tool.tool_key, tool]))

  const tier1ToolKeys = getTier1ToolKeys(input.mode)
  const tier1Tools: InjectedTool[] = tier1ToolKeys
    .map((toolKey) => toolDefsByKey.get(toolKey))
    .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool))
    .map((tool) => ({
      tool_key: tool.tool_key,
      display_name: tool.display_name,
      description: tool.description,
      tier: 'tier1',
      risk_level: tool.risk,
      intent_family: tool.intent_family,
      schema_json: z.toJSONSchema(tool.schema),
      schema_stub: false,
      rank: 1,
      why: ['tier1_always'],
    }))

  const ftsStartAt = performance.now()
  const candidates = await fetchTier2Candidates(normalizedQuery, input.tenant_id)
  const latencyMsFts = performance.now() - ftsStartAt

  const healthMap = await fetchHealthMap(
    input.tenant_id,
    candidates.map((candidate) => candidate.tool_key)
  )
  const providerSet = await fetchConnectorProviders(input.tenant_id)
  const agentAccess = await getAgentAllowedTools({
    tenantId: input.tenant_id,
    principalType: input.principal_type,
    principalId: input.principal_id,
    hatId: input.hat_id,
  })

  const candidateLogs: ToolCandidateLog[] = []
  const acceptedCandidates: Array<{
    row: Tier2CandidateRow
    effectiveRank: number
    reasons: string[]
  }> = []

  for (const row of candidates) {
    const rank = Math.max(row.rank_en, row.rank_de)
    const effectiveRank = rank + routeBoost(row.intent_family, input.route)
    const reasons: string[] = []

    if (effectiveRank < CONFIDENCE_THRESHOLD) {
      reasons.push('below_threshold')
    }

    if (includesNegativeKeyword(normalizedQuery, row.negative_keywords)) {
      reasons.push('negative_keyword_hit')
    }

    const health = healthMap.get(row.tool_key)
    if (health === 'down') {
      reasons.push('health_down')
    }

    const envRequires = Array.isArray(row.requires?.env) ? (row.requires?.env as unknown[]) : []
    if (envRequires.some((envName) => !process.env[String(envName)])) {
      reasons.push('prerequisites_missing')
    }

    const connectorRequires = Array.isArray(row.requires?.connectors)
      ? (row.requires?.connectors as unknown[])
      : []
    if (connectorRequires.length > 0) {
      const missingConnector = connectorRequires.some(
        (provider) => !providerSet.has(String(provider))
      )
      if (missingConnector) {
        reasons.push('prerequisites_missing')
      }
    }

    if (!agentAccess.allAllowed && !agentAccess.allowed.has(row.tool_key)) {
      reasons.push('policy_denied')
    }

    if (input.mode === 'talk' && row.risk_level !== 'read_only') {
      reasons.push('policy_denied')
    }

    const uiIntent = normalizeText(input.ui_intent || '')
    // Free text never authorizes a destructive tool (no word list); only the structured UI intent does.
    const destructiveAllowed = row.risk_level !== 'destructive' || uiIntent === 'bulk_delete_tasks'

    if (!destructiveAllowed) {
      reasons.push('destructive_blocked')
    }

    const accepted = reasons.length === 0
    candidateLogs.push({
      tool_key: row.tool_key,
      rank_en: row.rank_en,
      rank_de: row.rank_de,
      rank,
      effective_rank: effectiveRank,
      reasons: accepted ? ['accepted'] : reasons,
      accepted,
    })

    if (accepted) {
      acceptedCandidates.push({
        row,
        effectiveRank,
        reasons: [
          'confident_match',
          ...(routeBoost(row.intent_family, input.route) > 0 ? ['route_boost'] : []),
        ],
      })
    }
  }

  acceptedCandidates.sort((a, b) => b.effectiveRank - a.effectiveRank)

  if (acceptedCandidates.length > 1) {
    const top = acceptedCandidates[0]
    const second = acceptedCandidates[1]
    if (
      top.effectiveRank < MIN_STRONG_RANK &&
      top.effectiveRank - second.effectiveRank < AMBIGUITY_GAP
    ) {
      acceptedCandidates.length = 0
      candidateLogs.push({
        tool_key: '__ambiguity_gate__',
        rank_en: 0,
        rank_de: 0,
        rank: 0,
        effective_rank: 0,
        reasons: ['ambiguity_rejected'],
        accepted: false,
      })
    }
  }

  const selected = acceptedCandidates.slice(0, MAX_INJECTION_COUNT)
  let schemaBytesUsed = 0
  const tier2Tools: InjectedTool[] = []
  for (const item of selected) {
    const schemaBytes = Buffer.byteLength(JSON.stringify(item.row.schema_json ?? {}), 'utf8')
    const canInjectSchema = schemaBytesUsed + schemaBytes <= MAX_SCHEMA_BYTES
    if (canInjectSchema) {
      schemaBytesUsed += schemaBytes
    }

    tier2Tools.push({
      tool_key: item.row.tool_key,
      display_name: item.row.display_name,
      description: item.row.description,
      tier: 'tier2',
      risk_level: item.row.risk_level,
      intent_family: item.row.intent_family,
      schema_json: canInjectSchema ? item.row.schema_json : null,
      schema_stub: !canInjectSchema,
      rank: item.effectiveRank,
      why: canInjectSchema ? item.reasons : [...item.reasons, 'schema_budget_stub'],
    })
  }

  const acceptedLogs = candidateLogs.filter((item) => item.accepted)
  const injectedTools = [...tier1Tools, ...tier2Tools]
  const manual = buildActiveCapabilitiesManual({
    mode: input.mode,
    tier1: tier1Tools,
    tier2: tier2Tools,
  })

  const latencyMsTotal = performance.now() - startAt
  await writeRouterLog({
    requestId: input.request_id,
    tenantId: input.tenant_id,
    principalType: input.principal_type,
    principalId: input.principal_id,
    hatId: input.hat_id ?? null,
    route: input.route ?? null,
    userQuery: normalizedQuery,
    userQueryRaw: input.user_query,
    signals: {
      route: input.route ?? null,
      ui_intent: input.ui_intent ?? null,
      selected_entity: input.selected_entity ?? null,
      last_system_action_type: input.last_system_action_type ?? null,
      source: input.source,
      mode: input.mode,
    },
    candidates: candidateLogs,
    accepted: acceptedLogs,
    injectedTools: injectedTools.map((tool) => tool.tool_key),
    latencyMsTotal,
    latencyMsFts,
  })

  return {
    normalized_query: normalizedQuery,
    tier1_tools: tier1Tools,
    tier2_tools: tier2Tools,
    injected_tools: injectedTools,
    candidates: candidateLogs,
    accepted: acceptedLogs,
    active_capabilities_manual: manual,
    latency_ms_total: latencyMsTotal,
    latency_ms_fts: latencyMsFts,
  }
}

export async function searchToolDirectory(input: {
  tenant_id: string
  query: string
  categories?: string[]
  limit?: number
}) {
  const normalizedQuery = normalizeText(input.query)
  const rows = await fetchTier2Candidates(normalizedQuery, input.tenant_id)
  let filtered = rows
  if (Array.isArray(input.categories) && input.categories.length > 0) {
    const set = new Set(input.categories.map((item) => normalizeText(item)))
    filtered = filtered.filter((row) => set.has(normalizeText(row.intent_family.split('.')[0])))
  }

  return filtered.slice(0, input.limit ?? 10).map((row) => ({
    tool_key: row.tool_key,
    display_name: row.display_name,
    description: row.description,
    rank: Math.max(row.rank_en, row.rank_de),
    risk_level: row.risk_level,
    intent_family: row.intent_family,
  }))
}

export async function describeTool(input: {
  tenant_id: string
  principal_type: 'human' | 'agent' | 'system'
  principal_id: string
  hat_id?: string | null
  tool_key: string
}) {
  const row = await getDatabase()
    .selectFrom('tool_catalog')
    .selectAll()
    .where('tool_key', '=', input.tool_key)
    .where((eb) => eb.or([eb('tenant_id', 'is', null), eb('tenant_id', '=', input.tenant_id)]))
    .executeTakeFirst()

  if (!row) {
    return null
  }

  const health = await getDatabase()
    .selectFrom('tool_health')
    .select(['status', 'details', 'last_checked_at'])
    .where('tenant_id', '=', input.tenant_id)
    .where('tool_key', '=', input.tool_key)
    .executeTakeFirst()

  const agentAccess = await getAgentAllowedTools({
    tenantId: input.tenant_id,
    principalType: input.principal_type,
    principalId: input.principal_id,
    hatId: input.hat_id,
  })

  const allowed = agentAccess.allAllowed || agentAccess.allowed.has(row.tool_key)

  return {
    tool_key: row.tool_key,
    status: row.status,
    schema_json: row.schema_json,
    requires: row.requires,
    risk_level: row.risk_level,
    intent_family: row.intent_family,
    effective_access: allowed ? 'allow' : 'deny',
    deny_reason: allowed ? null : (agentAccess.reason ?? 'policy_denied'),
    health: health ?? {
      status: 'ok',
      details: {},
      last_checked_at: null,
    },
  }
}

export async function getMyCapabilities(input: {
  tenant_id: string
  principal_type: 'human' | 'agent' | 'system'
  principal_id: string
  hat_id?: string | null
  mode: ToolResolveMode
}) {
  const activeRows = await getDatabase()
    .selectFrom('tool_catalog')
    .selectAll()
    .where('status', '=', 'active')
    .where((eb) => eb.or([eb('tenant_id', 'is', null), eb('tenant_id', '=', input.tenant_id)]))
    .execute()

  const agentAccess = await getAgentAllowedTools({
    tenantId: input.tenant_id,
    principalType: input.principal_type,
    principalId: input.principal_id,
    hatId: input.hat_id,
  })

  const allowedTools: string[] = []
  const deniedTools: Array<{ tool_key: string; reason: string }> = []

  for (const row of activeRows) {
    const isTalkDenied = input.mode === 'talk' && row.risk_level !== 'read_only'
    const isAgentDenied = !agentAccess.allAllowed && !agentAccess.allowed.has(row.tool_key)
    if (isTalkDenied || isAgentDenied) {
      deniedTools.push({
        tool_key: row.tool_key,
        reason: isTalkDenied ? 'talk_mode_read_only' : 'policy_denied',
      })
      continue
    }
    allowedTools.push(row.tool_key)
  }

  return {
    principal: {
      type: input.principal_type,
      id: input.principal_id,
      hat_id: input.hat_id ?? null,
    },
    mode: input.mode,
    allowed_tools: allowedTools.sort(),
    denied_tools: deniedTools.sort((a, b) => a.tool_key.localeCompare(b.tool_key)),
    policy: {
      all_allowed: agentAccess.allAllowed,
      restricted_count: agentAccess.allAllowed ? 0 : deniedTools.length,
    },
  }
}

export const toolRouterInternals = {
  normalizeText,
  routeBoost,
  includesNegativeKeyword,
  buildActiveCapabilitiesManual,
}
