import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { parseChatModelSelection } from '../capabilities/modelRegistry'
import { configuredThinkingBudget, THINKING_BUDGET_CONFIG_KEY, type ThinkingProfileFields } from '../capabilities/thinkingLevel'
import { classifyProviderRoute, type ProviderRoute } from '../usage/providerAttempt'
import { classifyAttemptRoute, configuredProviderRoute, tokenPlanEndpointFingerprints } from '../usage/providerRoute'
import { hintInstructionFlags } from './lagebildHintSettings'
import { NATIVE_JUDGMENT_RUNTIME_KEYS, type NativeJudgmentRuntimeKey } from './nativeJudgmentWorkloads'
import {
  WORKSPACE_DEFAULT_RUNTIME_KEY, withoutConfiguredModel, type RuntimeProfileResolver, type DisabledRuntimeProfile,
} from '../profiles'
import type { AIWorkloadDefinition } from './types'
import type { RuntimeProfile } from '../profiles/types'
import {
  AI_WORKLOAD_CATALOG,
  AI_WORKLOAD_CATALOG_VERSION,
  parseAIWorkloadKey,
  type AIWorkloadKey,
} from './catalog'

type ResolverPort = Pick<RuntimeProfileResolver, 'resolve'> &
  Partial<Pick<RuntimeProfileResolver, 'resolveEmbedding' | 'resolveOptional' | 'resolveBound' | 'resolveStoredProfile'>>
type ProjectedResolution = Pick<
  Awaited<ReturnType<RuntimeProfileResolver['resolve']>>,
  'profile' | 'source' | 'binding_id' | 'warnings' | 'resolution_trace'
>

/** Read-only editor values for the unpersisted built-in mail-writing profile. */
export type AIWorkloadEditorProfile = Pick<
  RuntimeProfile,
  | 'temperature'
  | 'max_tokens'
  | 'top_p'
  | 'presence_penalty'
  | 'frequency_penalty'
  | 'response_format'
  | 'reasoning_enabled'
  | 'reasoning_effort'
  | 'thinking_enabled'
  | 'thinking_config'
  | 'tool_mode'
  | 'runtime_flags'
>

export interface AIWorkloadSettingsResolved {
  status: 'resolved'
  editor_profile?: AIWorkloadEditorProfile
  binding_id: string | null
  profile_id: string
  profile_key: string
  provider: string
  model: string
  source: string
  /** What the next call really uses, also for a workload that inherits the workspace default. */
  thinking: ThinkingProfileFields
  warnings: Array<{ code: string; message: string; field?: string }>
  resolution_trace: Array<{ step: string; matched: boolean; reason: string }>
}

export type AIWorkloadSettingsResolution =
  | AIWorkloadSettingsResolved
  | {
      status: 'disabled'
      profile_id: null
      profile_key: null
      provider: null
      model: null
      source: 'runtime_profile_binding' | 'no_binding'
      binding_id: string | null
      warnings: AIWorkloadSettingsResolved['warnings']
      resolution_trace: AIWorkloadSettingsResolved['resolution_trace']
    }

export interface AIWorkloadRouteUsage {
  token_plan: number
  direct: number
  other: number
  /** Each fallback is counted here only, outside the three ordinary route counts. */
  fallbacks: Array<{ from_provider: string; to_provider: string; reason: string; count: number }>
}

export interface AIWorkloadRouteWarning {
  code: 'direct_while_token_plan'
  token_plan_model: string
}

/** The last answered call, whatever the settings say. A fallback model shows up here. */
export interface AIWorkloadLastCall {
  provider: string
  model: string
  route: ProviderRoute
  at: string
  /** The model whose failed attempt this call replaced. */
  fallback_from: string | null
}

export interface AIWorkloadSettingsRow {
  configured_route: ProviderRoute | null
  credential_missing: boolean
  /** Last answered call of this setting within `LAST_CALL_DAYS`; null when there was none. */
  last_call: AIWorkloadLastCall | null
  route_usage_24h: AIWorkloadRouteUsage | null
  route_warning: AIWorkloadRouteWarning | null
  workload: AIWorkloadKey
  runtime_key: string
  /** The control edits the stored profile with this key instead of a binding of `runtime_key`. */
  setting_profile_key: string | null
  /** The workload whose setting applies while this one has none of its own; null means the default. */
  follows: AIWorkloadKey | null
  family: string
  description: string
  model_override: 'allowed' | 'forbidden'
  default_max_tokens: number | null
  /** Which kind of model can do this work. */
  model_kind: 'text' | 'judgment' | 'embedding'
  thinking_locked: 'off' | null
  /** Other catalog workloads that run on the same setting. */
  shared_with: AIWorkloadKey[]
  effective: AIWorkloadSettingsResolution
}

/** The workspace default model, which every workload without a setting of its own runs on. */
export interface AIWorkspaceDefaultRow {
  runtime_key: string
  effective: AIWorkloadSettingsResolution
  configured_route: ProviderRoute | null
  credential_missing: boolean
  last_call: AIWorkloadLastCall | null
  /** Workloads that follow it today. */
  followers: AIWorkloadKey[]
}

export interface AIWorkloadSettingsProjection {
  catalog_version: string
  workspace_default: AIWorkspaceDefaultRow
  workloads: AIWorkloadSettingsRow[]
  unlisted_usage_24h: Array<{
    workload: string
    route_usage_24h: AIWorkloadRouteUsage
    route_warning: AIWorkloadRouteWarning | null
  }> | null
}

function emptyUsage(): AIWorkloadRouteUsage {
  return { token_plan: 0, direct: 0, other: 0, fallbacks: [] }
}

async function readRouteDiagnostics(tenantId: string) {
  // A parent can predate the window. Only the child determines when and where to count it.
  const { rows } = await sql<{ plan_model: string } | {
    workload: string
    provider: string
    token_plan: boolean
    from_provider: string | null
    reason: string | null
    calls: string
    plan_model: null
  }>`
    SELECT a.workload, a.resolved_provider AS provider,
      a.endpoint_fingerprint = ANY(${[...tokenPlanEndpointFingerprints()]}::text[]) AS token_plan,
      p.resolved_provider AS from_provider,
      coalesce(nullif(o.error_code, ''), 'HTTP ' || o.http_status, o.terminal_status::text) AS reason,
      count(*) AS calls, NULL::text AS plan_model
    FROM ai_provider_attempt a
    LEFT JOIN ai_provider_attempt_outcome o ON o.tenant_id = a.tenant_id
      AND o.attempt_id = a.parent_attempt_id AND o.terminal_status IN ('failed', 'timed_out')
    LEFT JOIN ai_provider_attempt p ON p.tenant_id = a.tenant_id AND p.id = o.attempt_id
    WHERE a.tenant_id = ${tenantId}::uuid AND a.started_at > now() - interval '24 hours'
    GROUP BY 1, 2, 3, 4, 5
    UNION ALL
    SELECT DISTINCT NULL, provider, NULL::boolean, NULL, NULL, 0, model
    FROM ai_runtime_profile
    WHERE tenant_id = ${tenantId}::uuid AND is_enabled AND provider = 'tokenplan'
    ORDER BY 1, 2, 3, 4, 5, 7
  `.execute(getDatabase())

  const models: string[] = []
  const byWorkload = new Map<string, { usage: AIWorkloadRouteUsage; direct: Set<string> }>()
  for (const row of rows) {
    if (row.plan_model !== null) {
      const model = parseChatModelSelection(row.plan_model)?.nativeModel ?? row.plan_model
      models.push(model.replace(/^tokenplan\//i, ''))
      continue
    }
    const entry = byWorkload.get(row.workload) ?? { usage: emptyUsage(), direct: new Set<string>() }
    byWorkload.set(row.workload, entry)
    const route = row.token_plan ? 'token_plan' : classifyProviderRoute(row.provider)
    if (route === 'direct') entry.direct.add(row.provider)
    const count = Number(row.calls)
    if (row.from_provider && row.reason) {
      entry.usage.fallbacks.push({
        from_provider: row.from_provider, to_provider: row.provider, reason: row.reason, count,
      })
    } else {
      entry.usage[route === 'typesafe' ? 'other' : route] += count
    }
  }

  /** `configured` is the provider of the setting when its credential really is billed directly. */
  function warning(workload: string, configured?: string | null): AIWorkloadRouteWarning | null {
    const providers = [...(byWorkload.get(workload)?.direct ?? [])]
    if (configured) providers.unshift(configured)
    for (const provider of providers) {
      const model = models.find(name => name.toLowerCase().startsWith(provider.toLowerCase()))
      if (model) return { code: 'direct_while_token_plan', token_plan_model: model }
    }
    return null
  }
  return { byWorkload, warning }
}

const LAST_CALL_DAYS = 7
/** Names under which the attempt log keeps the calls of a catalog workload. */
const RECORDED_AS: Partial<Record<AIWorkloadKey, readonly string[]>> = {
  'chat.primary': ['canonical_agent.chat', 'chat.primary'],
  'prepared.embedding.chunk': ['prepared.chunk_embedding'],
  'prepared.embedding.query': ['prepared.query_embedding'],
}

async function readLastCalls(tenantId: string) {
  const { rows } = await sql<{
    workload: string; resolved_provider: string; model: string; endpoint_fingerprint: string
    started_at: Date | string; fallback_from: string | null
  }>`
    SELECT DISTINCT ON (a.workload) a.workload, a.resolved_provider, a.resolved_model AS model,
      a.endpoint_fingerprint, a.started_at,
      CASE WHEN po.terminal_status IN ('failed', 'timed_out')
        AND (p.resolved_model, p.resolved_provider) IS DISTINCT FROM (a.resolved_model, a.resolved_provider)
        THEN p.resolved_model END AS fallback_from
    FROM ai_provider_attempt a
    JOIN ai_provider_attempt_outcome o ON o.tenant_id = a.tenant_id AND o.attempt_id = a.id
      AND o.terminal_status = 'succeeded'
    LEFT JOIN ai_provider_attempt p ON p.tenant_id = a.tenant_id AND p.id = a.parent_attempt_id
    LEFT JOIN ai_provider_attempt_outcome po ON po.tenant_id = p.tenant_id AND po.attempt_id = p.id
    WHERE a.tenant_id = ${tenantId}::uuid AND a.started_at > now() - make_interval(days => ${LAST_CALL_DAYS})
    ORDER BY a.workload, a.started_at DESC
  `.execute(getDatabase())
  const byWorkload = new Map(rows.map(row => [row.workload, {
    provider: row.resolved_provider, model: row.model, route: classifyAttemptRoute(row),
    at: new Date(row.started_at).toISOString(), fallback_from: row.fallback_from,
  } satisfies AIWorkloadLastCall]))
  return (names: readonly string[]): AIWorkloadLastCall | null => names
    .flatMap(name => byWorkload.get(name) ?? [])
    .sort((left, right) => right.at.localeCompare(left.at))[0] ?? null
}

function projectResolution(
  workload: AIWorkloadKey | null,
  resolved: ProjectedResolution | DisabledRuntimeProfile
): AIWorkloadSettingsResolution {
  if (resolved.profile === null) {
    return {
      status: 'disabled',
      profile_id: null,
      profile_key: null,
      provider: null,
      model: null,
      source: resolved.source,
      binding_id: (resolved as DisabledRuntimeProfile).binding_id,
      warnings: resolved.warnings.map(({ code, message, field }) => ({
        code,
        message,
        ...(field ? { field } : {}),
      })),
      resolution_trace: resolved.resolution_trace.map(({ step, matched, reason }) => ({
        step,
        matched,
        reason,
      })),
    }
  }
  return {
    status: 'resolved' as const,
    ...(['mail.compose', 'mail.composer'].includes(workload ?? '') && resolved.source === 'built_in_default'
      ? {
          editor_profile: {
            temperature: resolved.profile.temperature,
            max_tokens: resolved.profile.max_tokens,
            top_p: resolved.profile.top_p,
            presence_penalty: resolved.profile.presence_penalty,
            frequency_penalty: resolved.profile.frequency_penalty,
            reasoning_enabled: resolved.profile.reasoning_enabled,
            reasoning_effort: resolved.profile.reasoning_effort,
            thinking_enabled: resolved.profile.thinking_enabled,
            tool_mode: resolved.profile.tool_mode,
            // This DTO is only for the trusted built-in profile, whose structured configs are empty.
            // Never copy arbitrary flags, capabilities, credentials or endpoints from resolver internals.
            response_format: {},
            thinking_config: {},
            runtime_flags: { built_in_default: true },
          },
        }
      : {}),
    ...(['lagebild.hint_judgment', 'lagebild.hint_semantics'].includes(workload ?? '')
      ? {
          editor_profile: {
            temperature: resolved.profile.temperature,
            max_tokens: resolved.profile.max_tokens,
            top_p: resolved.profile.top_p,
            presence_penalty: resolved.profile.presence_penalty,
            frequency_penalty: resolved.profile.frequency_penalty,
            reasoning_enabled: resolved.profile.reasoning_enabled,
            reasoning_effort: resolved.profile.reasoning_effort,
            thinking_enabled: resolved.profile.thinking_enabled,
            tool_mode: resolved.profile.tool_mode,
            response_format: {},
            thinking_config: {},
            runtime_flags: hintInstructionFlags(
              workload ?? '',
              resolved.profile.runtime_flags
            ),
          },
        }
      : {}),
    binding_id: resolved.binding_id ?? null,
    profile_id: resolved.profile.id,
    profile_key: resolved.profile.profile_key,
    provider: resolved.profile.provider,
    model: resolved.profile.model,
    source: resolved.source,
    thinking: {
      thinking_enabled: resolved.profile.thinking_enabled,
      reasoning_enabled: resolved.profile.reasoning_enabled,
      reasoning_effort: resolved.profile.reasoning_effort,
      thinking_config: configuredThinkingBudget(resolved.profile.thinking_config) === null ? {}
        : { [THINKING_BUDGET_CONFIG_KEY]: configuredThinkingBudget(resolved.profile.thinking_config) },
    },
    warnings: resolved.warnings.map((warning) => ({
      code: warning.code,
      message: warning.message,
      ...(warning.field ? { field: warning.field } : {}),
    })),
    resolution_trace: resolved.resolution_trace.map((entry) => ({
      step: entry.step,
      matched: entry.matched,
      reason: entry.reason,
    })),
  }
}

function modelKind(runtimeKey: string): AIWorkloadSettingsRow['model_kind'] {
  if (NATIVE_JUDGMENT_RUNTIME_KEYS.includes(runtimeKey)) return 'judgment'
  return runtimeKey.startsWith('prepared.embedding.') ? 'embedding' : 'text'
}

/**
 * Builds the secret-free Workspace settings projection from the same closed workload
 * catalog and runtime-profile resolver used by canonical execution. The explicit DTO
 * prevents credentials or provider endpoints from being serialized if resolver internals grow.
 */
export async function buildAIWorkloadSettingsProjection(input: {
  tenantId: string
  userId: string
  resolver: ResolverPort
  /** Reads a week of the attempt log, so only the settings of one piece of work ask for it. */
  lastCalls?: boolean
}): Promise<AIWorkloadSettingsProjection> {
  const definitions: readonly AIWorkloadDefinition<AIWorkloadKey>[] = Object.values(AI_WORKLOAD_CATALOG)
  const scope = { tenantId: input.tenantId, userId: input.userId }
  const resolveKey = (runtimeKey: string): Promise<ProjectedResolution | DisabledRuntimeProfile> => {
    if (NATIVE_JUDGMENT_RUNTIME_KEYS.includes(runtimeKey) && input.resolver.resolveOptional)
      return input.resolver.resolveOptional({ ...scope, runtimeKey: runtimeKey as NativeJudgmentRuntimeKey })
    // Embedding workloads resolve only through resolveEmbedding (no chat fallback); asking the
    // chat resolver for them throws and took the whole projection down with a 500. The source type
    // matches PreparedEmbeddingService, including source-scoped bindings.
    if ((runtimeKey === 'prepared.embedding.chunk' || runtimeKey === 'prepared.embedding.query') &&
        input.resolver.resolveEmbedding)
      return input.resolver.resolveEmbedding({ ...scope, runtimeKey, sourceType: 'prepared-retrieval' })
    // One workload without a usable model must not take the settings page down with it.
    return input.resolver.resolve({ ...scope, runtimeKey }).catch(withoutConfiguredModel)
  }
  /** The stored setting behind a workload: the profile it is read from by key, or its runtime key. */
  const settingOf = (row: AIWorkloadDefinition<AIWorkloadKey>) => row.setting_profile_key ?? row.runtime_key
  const settings = new Map<string, Promise<ProjectedResolution | DisabledRuntimeProfile>>(
    [WORKSPACE_DEFAULT_RUNTIME_KEY, ...definitions
      .filter(row => !row.setting_profile_key && row.key !== 'chat.companion').map(row => row.runtime_key)]
      .filter((key, index, keys) => keys.indexOf(key) === index)
      .map(runtimeKey => [runtimeKey, resolveKey(runtimeKey)] as const)
  )
  const { resolveStoredProfile, resolveBound } = input.resolver
  for (const { setting_profile_key: profileKey, runtime_key } of definitions) {
    if (profileKey && !settings.has(profileKey)) settings.set(profileKey, resolveStoredProfile
      ? resolveStoredProfile.call(input.resolver, { tenantId: input.tenantId, profileKey }).catch(withoutConfiguredModel)
      : resolveKey(runtime_key))
  }
  // A companion message starts from its own setting, otherwise from the setting of the chat.
  const ownCompanion = resolveBound
    ? resolveBound.call(input.resolver, { ...scope, runtimeKey: 'chat.companion' }) : Promise.resolve(null)
  // All reads start at once. The first failure answers the request; the others must not end the process.
  for (const pending of [...settings.values(), ownCompanion]) pending.catch(() => undefined)

  const diagnostics = readRouteDiagnostics(input.tenantId).catch(() => null)
  const lastCalls = input.lastCalls ? readLastCalls(input.tenantId).catch(() => null) : null
  const routes = new Map<string, Promise<{ route: ProviderRoute | null; credential_missing: boolean }>>()
  const routeOf = (resolved: ProjectedResolution | DisabledRuntimeProfile) => {
    if (!resolved.profile) return { route: null, credential_missing: false }
    const { provider, model } = resolved.profile
    const key = `${provider} ${model}`
    const known = routes.get(key) ?? configuredProviderRoute({ tenantId: input.tenantId, provider, model })
      .catch(() => ({ route: null, credential_missing: false }))
    routes.set(key, known)
    return known
  }
  const workloads = await Promise.all(
    definitions.map(async (definition): Promise<AIWorkloadSettingsRow> => {
      const companion = definition.key === 'chat.companion' ? await ownCompanion : null
      const follows = definition.key === 'chat.companion' && !companion ? 'chat.primary' as const : null
      const resolved = companion ??
        await settings.get(settingOf(follows ? AI_WORKLOAD_CATALOG[follows] : definition))!
      const [usage, configured, lastCall] = await Promise.all([diagnostics, routeOf(resolved), lastCalls])
      const shared = definitions.filter(row => settingOf(row) === settingOf(definition)).map(row => row.key)
      return {
        configured_route: configured.route,
        credential_missing: configured.credential_missing,
        last_call: lastCall?.(shared.flatMap(key => RECORDED_AS[key] ?? [key])) ?? null,
        route_usage_24h: usage ? usage.byWorkload.get(definition.key)?.usage ?? emptyUsage() : null,
        route_warning: usage?.warning(definition.key,
          configured.route === 'direct' ? resolved.profile?.provider : null) ?? null,
        workload: parseAIWorkloadKey(definition.key),
        runtime_key: definition.runtime_key,
        setting_profile_key: definition.setting_profile_key ?? null,
        follows,
        family: definition.family,
        description: definition.description,
        model_override: definition.model_override,
        default_max_tokens: definition.default_max_tokens,
        model_kind: modelKind(definition.runtime_key),
        thinking_locked: definition.thinking_locked ?? null,
        shared_with: shared.filter(key => key !== definition.key),
        effective: projectResolution(definition.key, resolved),
      }
    })
  )

  const usage = await diagnostics
  const standard = await settings.get(WORKSPACE_DEFAULT_RUNTIME_KEY)!
  const standardRoute = await routeOf(standard)
  const listed = new Set<string>(workloads.map(row => row.workload))
  return {
    unlisted_usage_24h: usage
      ? [...usage.byWorkload].filter(([key]) => !listed.has(key)).map(([workload, entry]) => ({
          workload,
          route_usage_24h: entry.usage,
          route_warning: usage.warning(workload),
        }))
      : null,
    catalog_version: AI_WORKLOAD_CATALOG_VERSION,
    workspace_default: {
      runtime_key: WORKSPACE_DEFAULT_RUNTIME_KEY,
      effective: projectResolution(null, standard),
      configured_route: standardRoute.route,
      credential_missing: standardRoute.credential_missing,
      last_call: (await lastCalls)?.([WORKSPACE_DEFAULT_RUNTIME_KEY]) ?? null,
      followers: workloads
        .filter(row => row.effective.status === 'resolved' && row.effective.source === 'workspace_default')
        .map(row => row.workload),
    },
    workloads,
  }
}
