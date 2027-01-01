import type { NativeJudgmentRuntimeKey } from '../workloads/nativeJudgmentWorkloads'
import { serialize } from 'node:v8'
import { modelRuntimeCache } from '../ModelRuntimeCache'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getKnowledgeEmbeddingModelCapability } from '../capabilities/embeddingModelRegistry'
import { getCapabilityByModel, getProviderModelCapability } from '../capabilities'
import { resolveRuntimeThinking, THINKING_OFF, thinkingCanBeSwitchedOff } from '../capabilities/thinkingLevel'
import { AI_WORKLOAD_CATALOG } from '../workloads/catalog'
import type { AIWorkloadDefinition } from '../workloads/types'
import {
  FOLLOWER_PROFILE_KEYS,
  assertYouTubeRuntimeProfileBinding,
  assertNativeIntentProfileBinding,
  RuntimeProfileService,
  RuntimeProfileValidationError,
} from './RuntimeProfileService'
import { resolveLegacyAgentRuntimeProfile } from './legacyAgentModelConfigAdapter'
import { withEndpointModelFacts } from '../../services/ModelCapabilityService'
import type {
  ResolvedRuntimeProfile,
  DisabledRuntimeProfile,
  ResolvedEmbeddingRuntimeProfile,
  PreparedEmbeddingRuntimeKey,
  RuntimeProfile,
  RuntimeProfileBinding,
  RuntimeProfileResolveInput,
  RuntimeProfileWarning,
} from './types'

/** The binding every workload without a setting of its own runs on. */
export const WORKSPACE_DEFAULT_RUNTIME_KEY = 'global.default'

const WORKLOAD_KEYS_WITHOUT_INHERITED_THINKING: ReadonlySet<string> = new Set(
  Object.values(AI_WORKLOAD_CATALOG as Record<string, AIWorkloadDefinition>)
    .filter(workload => workload.inherited_thinking === 'off').map(workload => workload.runtime_key)
)

/** Neither the workload nor the workspace names a usable model. Never answered with a model from code. */
export class RuntimeProfileNotConfiguredError extends Error {
  readonly code = 'AI_RUNTIME_MODEL_NOT_CONFIGURED'
  readonly settings_path = '/automations?process=model.default'

  constructor(readonly runtime_key: string) {
    super(`No AI model is set for ${runtime_key}, and the workspace has no usable default model. ` +
      'Choose one under Automations, "Standardmodell" (/automations?process=model.default).')
    this.name = 'RuntimeProfileNotConfiguredError'
  }
}

/** For callers that go on without a model and say so. Every other failure still propagates. */
export function withoutConfiguredModel(error: unknown): DisabledRuntimeProfile {
  if ((error as { code?: unknown })?.code !== 'AI_RUNTIME_MODEL_NOT_CONFIGURED') throw error
  return {
    profile: null, source: 'no_binding', binding_id: null, resolution_trace: [],
    warnings: [{ code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED', message: (error as Error).message }],
  }
}

const SCOPE_ORDER = ['session', 'recipe', 'source', 'hat', 'agent', 'user', 'global'] as const

type ResolutionCacheDependencies = { state: boolean; session: boolean; hat: boolean; recipe: boolean }
type ObserveBindings = (bindings: readonly RuntimeProfileBinding[]) => void

function resolutionDependencyFingerprint(
  input: RuntimeProfileResolveInput,
  dependencies: ResolutionCacheDependencies
): string {
  return serialize([
    dependencies.state ? input.state : undefined,
    dependencies.session ? input.sessionId : undefined,
    dependencies.hat ? input.hatId : undefined,
    dependencies.recipe ? input.recipeKey : undefined,
  ]).toString('base64')
}

/** Lower numeric values are evaluated first within the same scope. */
export const RUNTIME_BINDING_PRIORITY_DIRECTION = 'lower_numeric_value_wins' as const

export function compareRuntimeBindingsWithinScope(
  left: RuntimeProfileBinding,
  right: RuntimeProfileBinding
): number {
  const priority = left.priority - right.priority
  if (priority !== 0) return priority
  const created = new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
  if (created !== 0) return created
  return left.id.localeCompare(right.id)
}

function stateValueMatches(actual: unknown, expected: unknown): boolean {
  if (expected === undefined) return true
  if (Array.isArray(expected)) {
    return expected.some((item) => stateValueMatches(actual, item))
  }
  return String(actual ?? '') === String(expected ?? '')
}

function conditionMatches(
  condition: Record<string, unknown>,
  input: RuntimeProfileResolveInput
): boolean {
  const keys = Object.keys(condition || {})
  if (keys.length === 0) return true
  const state = input.state || {}
  const derived: Record<string, unknown> = {
    runtime_key: input.runtimeKey,
    user_id: input.userId,
    agent_id: input.agentId,
    hat_id: input.hatId,
    source_type: input.sourceType,
    recipe_key: input.recipeKey,
    session_id: input.sessionId,
    ...state,
  }

  return keys.every((key) => stateValueMatches(derived[key], condition[key]))
}

export function bindingMatchesScope(
  binding: RuntimeProfileBinding,
  input: RuntimeProfileResolveInput
): { matched: boolean; reason: string } {
  switch (binding.scope_type) {
    case 'session':
      return {
        matched: Boolean(input.sessionId && binding.scope_id === input.sessionId),
        reason: input.sessionId ? 'session scope id checked' : 'no session id in request',
      }
    case 'recipe':
      return {
        matched:
          Boolean(input.recipeKey) && (!binding.scope_id || binding.scope_id === input.recipeKey),
        reason: !input.recipeKey
          ? 'no recipe key in request'
          : !binding.scope_id
            ? 'recipe binding has no scope id; condition decides eligibility'
            : binding.scope_id === input.recipeKey
              ? 'recipe scope id matched'
              : 'recipe scope id did not match',
      }
    case 'source':
      return {
        matched:
          Boolean(input.sourceType) && (!binding.scope_id || binding.scope_id === input.sourceType),
        reason: !input.sourceType
          ? 'no source type in request'
          : !binding.scope_id
            ? 'source binding has no scope id; condition decides eligibility'
            : binding.scope_id === input.sourceType
              ? 'source scope id matched'
              : 'source scope id did not match',
      }
    case 'hat':
      return {
        matched: Boolean(input.hatId && binding.scope_id === input.hatId),
        reason: input.hatId ? 'hat scope id checked' : 'no hat id in request',
      }
    case 'agent':
      return {
        matched: Boolean(input.agentId && binding.scope_id === input.agentId),
        reason: input.agentId ? 'agent scope id checked' : 'no agent id in request',
      }
    case 'user':
      return {
        matched: Boolean(input.userId && binding.scope_id === input.userId),
        reason: input.userId ? 'user scope id checked' : 'no user id in request',
      }
    case 'global':
      return { matched: true, reason: 'global binding is eligible' }
    default:
      return { matched: false, reason: 'unknown scope type' }
  }
}

export class RuntimeProfileResolver {
  private readonly service: RuntimeProfileService

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly options: { initializeDefaults?: boolean } = {}
  ) {
    this.service = new RuntimeProfileService(db)
  }

  /** The existing cache owns the generation fence; dependency metadata is local to its loader. */
  private async readResolution<T>(
    mode: 'resolve' | 'bound' | 'optional' | 'embedding',
    input: RuntimeProfileResolveInput,
    load: (observeBindings: ObserveBindings) => Promise<T>
  ): Promise<T> {
    // Preserve the former uncached behavior for inputs the cache cannot serialize.
    try { serialize(input) } catch { return load(() => {}) }
    const result = await modelRuntimeCache.read({
      db: this.db, tenantId: input.tenantId, domain: 'profile',
      key: [mode, this.options, input.tenantId, input.runtimeKey,
        input.userId, input.agentId, input.sourceType],
      load: async () => {
        const dependencies: ResolutionCacheDependencies = { state: false, session: false, hat: false, recipe: false }
        const value = await load(bindings => {
          // Optional inactive bindings also affect disabled-result identity and trace. One resolution
          // can read several keys (its own, then the default), so each read only adds dependencies.
          const state = bindings.some(binding => Object.keys(binding.condition || {}).length > 0)
          const scoped = (scope: string) => state || bindings.some(binding => binding.scope_type === scope)
          dependencies.state ||= state
          dependencies.session ||= scoped('session')
          dependencies.hat ||= scoped('hat')
          dependencies.recipe ||= scoped('recipe')
        })
        return { value, dependencies, fingerprint: resolutionDependencyFingerprint(input, dependencies) }
      },
      // Conditions still see the entire original state, including source-message IDs.
      // With no such dependency, a new message/session reuses the same resolved profile.
      valid: cached => cached.fingerprint === resolutionDependencyFingerprint(input, cached.dependencies),
    })
    return result.value
  }

  async resolve(input: RuntimeProfileResolveInput): Promise<ResolvedRuntimeProfile> {
    return this.withObservedFacts(input.tenantId,
      await this.readResolution('resolve', input, observe => this.resolveUncached(input, observe)))
  }

  /** Read after the profile cache: a later observation on the operator's own server needs no profile change. */
  private async withObservedFacts(tenantId: string, resolved: ResolvedRuntimeProfile): Promise<ResolvedRuntimeProfile> {
    const capability = await withEndpointModelFacts(tenantId, resolved.capability, this.db)
    return capability === resolved.capability ? resolved : { ...resolved, capability }
  }

  /** The setting stored for exactly this key, or null. Nothing is inherited. */
  async resolveBound(input: RuntimeProfileResolveInput): Promise<ResolvedRuntimeProfile | null> {
    const bound = await this.readResolution('bound', input, async observe => {
      if (this.options.initializeDefaults !== false) await this.service.ensureTenantDefaults(input.tenantId)
      return this.resolveFromBindings(input, [], [], false, false, observe)
    })
    return bound && this.withObservedFacts(input.tenantId, bound)
  }

  /** A setting that is read by the key of its profile, such as the chat's (`setting_profile_key`). */
  async resolveStoredProfile(input: { tenantId: string; profileKey: string }): Promise<ResolvedRuntimeProfile> {
    if (this.options.initializeDefaults !== false) await this.service.ensureTenantDefaults(input.tenantId)
    const stored = await this.readEnabledProfile(input.tenantId, input.profileKey)
    if (!stored) throw new RuntimeProfileNotConfiguredError(input.profileKey)
    const step = { step: `profile:${input.profileKey}`, matched: true, reason: 'Read by profile key.' }
    return this.withObservedFacts(input.tenantId,
      this.resolvedFrom(stored, { source: 'stored_profile', resolution_trace: [step] }))
  }

  private async readEnabledProfile(tenantId: string, profileKey: string): Promise<RuntimeProfile | null> {
    const row = await this.db.selectFrom('ai_runtime_profile').selectAll()
      .where('tenant_id', '=', tenantId).where('profile_key', '=', profileKey)
      .where('is_enabled', '=', true).executeTakeFirst()
    return row ? this.service.normalizeProfile(row as RuntimeProfile) : null
  }

  /** Thinking, limits and warnings of a stored profile against the model it names. */
  private resolvedFrom(
    profile: RuntimeProfile,
    from: Pick<ResolvedRuntimeProfile, 'source' | 'resolution_trace' | 'binding_id'>
  ): ResolvedRuntimeProfile {
    const { capability, warnings, disabled_parameters } = this.service.enrichProfile(profile)
    if (!capability) throw new RuntimeProfileNotConfiguredError(profile.profile_key)
    const thinking = resolveRuntimeThinking(profile, capability)
    return {
      ...from,
      profile: { ...profile, ...thinking.fields, source: from.source, persisted_profile_id: profile.id },
      profile_id: profile.id,
      capability,
      warnings: warnings.map(({ code, message, field }) => ({ code, message, field })),
      disabled_parameters,
    }
  }

  private async resolveUncached(
    input: RuntimeProfileResolveInput, observeBindings: ObserveBindings
  ): Promise<ResolvedRuntimeProfile> {
    if (input.runtimeKey === 'prepared.embedding.chunk' || input.runtimeKey === 'prepared.embedding.query') {
      throw new Error('Prepared embedding workloads require resolveEmbedding; chat fallback is not allowed.')
    }
    if (this.options.initializeDefaults !== false) {
      await this.service.ensureTenantDefaults(input.tenantId)
    }
    const resolutionTrace: ResolvedRuntimeProfile['resolution_trace'] = []
    const warnings: RuntimeProfileWarning[] = []

    const direct = await this.resolveFromBindings(input, resolutionTrace, warnings, false, false, observeBindings)
    if (direct) {
      return direct
    }
    // The composer starts with the current mail-writing choice, but never exposes its
    // persisted identity as editable composer state: the first edit creates its own binding.
    if (input.runtimeKey === 'mail.composer') {
      const inherited = await this.resolveUncached({ ...input, runtimeKey: 'mail.compose' }, observeBindings)
      return { ...inherited, source: 'built_in_default', binding_id: undefined, profile_id: undefined,
        profile: { ...inherited.profile, id: 'built_in:mail.composer', profile_key: 'built_in.mail.composer',
          source: 'built_in_default', persisted_profile_id: null,
          runtime_flags: { ...inherited.profile.runtime_flags, built_in_default: true } },
        resolution_trace: [...resolutionTrace, ...inherited.resolution_trace, {
          step: 'mail.composer:mail.compose_default', matched: true,
          reason: 'No composer binding; inherit the current mail-writing model and parameters.',
        }] }
    }
    // The companion has no binding of its own until the owner picks one: it then runs exactly like
    // a normal chat turn.
    if (input.runtimeKey === 'chat.companion') {
      return this.resolveUncached({ ...input, runtimeKey: 'canonical_agent.chat' }, observeBindings)
    }

    if (input.agentId) {
      const legacy = await resolveLegacyAgentRuntimeProfile(
        { tenantId: input.tenantId, agentId: input.agentId },
        this.db
      )
      if (legacy) {
        legacy.resolution_trace = resolutionTrace.concat(legacy.resolution_trace)
        return legacy
      }
      resolutionTrace.push({
        step: 'legacy_agent_model_config',
        matched: false,
        reason: 'No legacy agent_model_config row matched.',
      })
    }

    // One default model per workspace, and it is in the database. Nothing here names a model.
    const fallback = input.runtimeKey === WORKSPACE_DEFAULT_RUNTIME_KEY ? null
      : await this.resolveFromBindings({ ...input, runtimeKey: WORKSPACE_DEFAULT_RUNTIME_KEY },
          resolutionTrace, warnings, false, false, observeBindings)
    if (!fallback) throw new RuntimeProfileNotConfiguredError(input.runtimeKey)
    const followed: RuntimeProfileWarning = {
      code: 'WORKSPACE_DEFAULT_USED',
      message: `${input.runtimeKey} has no setting of its own; it follows the workspace default model.`,
    }
    // Seeded work without a binding keeps what belongs to the work itself (instructions, schedule,
    // output format, thinking). Only the model comes from the default.
    const work = FOLLOWER_PROFILE_KEYS.has(input.runtimeKey)
      ? await this.readEnabledProfile(input.tenantId, input.runtimeKey) : null
    if (work) {
      const { provider, model, protocol, runtime_flags } = fallback.profile
      const resolved = this.resolvedFrom({
        ...work, provider, model, protocol,
        // Routing a gateway provider needs for this model travels with the model.
        runtime_flags: runtime_flags.openrouter_provider
          ? { ...work.runtime_flags, openrouter_provider: runtime_flags.openrouter_provider } : work.runtime_flags,
      }, { source: 'workspace_default', resolution_trace: resolutionTrace })
      return { ...resolved, warnings: [...warnings, ...resolved.warnings, followed] }
    }
    return {
      ...fallback,
      source: 'workspace_default',
      profile: {
        ...fallback.profile,
        ...(WORKLOAD_KEYS_WITHOUT_INHERITED_THINKING.has(input.runtimeKey) &&
          thinkingCanBeSwitchedOff(fallback.capability) ? THINKING_OFF : {}),
        source: 'workspace_default',
      },
      warnings: [...warnings, ...fallback.warnings, followed],
    }
  }

  async resolveOptional(input: RuntimeProfileResolveInput & {
    runtimeKey: NativeJudgmentRuntimeKey
  }): Promise<ResolvedRuntimeProfile | DisabledRuntimeProfile> {
    return this.readResolution('optional', input, observe => this.resolveOptionalUncached(input, observe))
  }

  /** Native judgments may be unavailable; general execution keeps resolve's required-profile contract. */
  private async resolveOptionalUncached(input: RuntimeProfileResolveInput & {
    runtimeKey: NativeJudgmentRuntimeKey
  }, observeBindings: ObserveBindings): Promise<ResolvedRuntimeProfile | DisabledRuntimeProfile> {
    if (this.options.initializeDefaults !== false) {
      await this.service.ensureTenantDefaults(input.tenantId)
    }
    const trace: ResolvedRuntimeProfile['resolution_trace'] = []
    const warnings: RuntimeProfileWarning[] = []
    const resolved = await this.resolveFromBindings(input, trace, warnings, false, true, observeBindings)
    if (resolved) return resolved
    return {
      profile: null, source: 'no_binding', binding_id: null,
      warnings: warnings.concat({ code: 'OPTIONAL_WORKLOAD_DISABLED', message: 'No matching enabled normalizer profile binding; this optional workload is OFF.' }),
      resolution_trace: trace,
    }
  }

  async resolveEmbedding(
    input: RuntimeProfileResolveInput & { runtimeKey: PreparedEmbeddingRuntimeKey }
  ): Promise<ResolvedEmbeddingRuntimeProfile> {
    const resolved = await this.readResolution('embedding', input, observe => this.resolveEmbeddingUncached(input, observe))
    // A missing configuration is revision-bound DATA, not a successful runtime or an auth permit.
    // Cache that absence with the same condition fingerprint, then preserve the public failure.
    if (!resolved) throw new Error(`No valid embedding runtime binding for ${input.runtimeKey}.`)
    return resolved
  }

  private async resolveEmbeddingUncached(
    input: RuntimeProfileResolveInput & { runtimeKey: PreparedEmbeddingRuntimeKey },
    observeBindings: ObserveBindings
  ): Promise<ResolvedEmbeddingRuntimeProfile | null> {
    if (input.runtimeKey !== 'prepared.embedding.chunk' && input.runtimeKey !== 'prepared.embedding.query') {
      throw new Error('Unsupported prepared embedding runtime key.')
    }
    if (this.options.initializeDefaults !== false) {
      await this.service.ensureTenantDefaults(input.tenantId)
    }
    const trace: ResolvedRuntimeProfile['resolution_trace'] = []
    const warnings: RuntimeProfileWarning[] = []
    const resolved = await this.resolveFromBindings(input, trace, warnings, true, false, observeBindings)
    return resolved
  }

  private async resolveFromBindings(
    input: RuntimeProfileResolveInput,
    resolutionTrace: ResolvedRuntimeProfile['resolution_trace'],
    warnings: RuntimeProfileWarning[],
    embedding: true,
    optional: false,
    observeBindings: ObserveBindings
  ): Promise<ResolvedEmbeddingRuntimeProfile | null>
  private async resolveFromBindings(
    input: RuntimeProfileResolveInput,
    resolutionTrace: ResolvedRuntimeProfile['resolution_trace'],
    warnings: RuntimeProfileWarning[],
    embedding: false,
    optional: false,
    observeBindings: ObserveBindings
  ): Promise<ResolvedRuntimeProfile | null>
  private async resolveFromBindings(
    input: RuntimeProfileResolveInput,
    resolutionTrace: ResolvedRuntimeProfile['resolution_trace'],
    warnings: RuntimeProfileWarning[],
    embedding: false,
    optional: true,
    observeBindings: ObserveBindings
  ): Promise<ResolvedRuntimeProfile | DisabledRuntimeProfile | null>
  private async resolveFromBindings(
    input: RuntimeProfileResolveInput,
    resolutionTrace: ResolvedRuntimeProfile['resolution_trace'],
    warnings: RuntimeProfileWarning[],
    embedding: boolean,
    optional: boolean,
    observeBindings: ObserveBindings
  ): Promise<ResolvedRuntimeProfile | ResolvedEmbeddingRuntimeProfile | DisabledRuntimeProfile | null> {
    let query = this.db
      .selectFrom('ai_runtime_profile_binding')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('runtime_key', '=', input.runtimeKey)
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
    if (!optional) query = query.where('is_active', '=', true)
    const bindings = await query.execute()
    observeBindings(bindings)

    if (bindings.length === 0) {
      resolutionTrace.push({
        step: `${input.runtimeKey}:bindings`,
        matched: false,
        reason: 'No active bindings found for runtime key.',
      })
      warnings.push({
        code: 'NO_RUNTIME_BINDING_FOUND',
        message: `No active runtime binding found for ${input.runtimeKey}.`,
      })
      return null
    }

    let disabledBindingId: string | null = null
    for (const scope of SCOPE_ORDER) {
      const scopedBindings = bindings
        .filter((binding) => binding.scope_type === scope)
        .sort(compareRuntimeBindingsWithinScope)
      for (const binding of scopedBindings) {
        const scopeMatch = bindingMatchesScope(binding, input)
        const matchesCondition = conditionMatches(binding.condition, input)
        const matched = scopeMatch.matched && matchesCondition
        resolutionTrace.push({
          step: `${input.runtimeKey}:${scope}`,
          matched,
          reason: matched
            ? `Matched binding ${binding.id}; ${RUNTIME_BINDING_PRIORITY_DIRECTION}.`
            : `${scopeMatch.reason}; condition ${matchesCondition ? 'matched' : 'did not match'}.`,
        })
        if (!matched) continue
        if (optional && !binding.is_active) {
          resolutionTrace.push({ step: `${input.runtimeKey}:disabled`, matched: true,
            reason: `Binding ${binding.id} is inactive; continuing other matching bindings.` })
          disabledBindingId ??= binding.id
          continue
        }

        const profile = await this.db
          .selectFrom('ai_runtime_profile')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', binding.profile_id)
          .where('is_enabled', '=', true)
          .executeTakeFirst()

        if (!profile) {
          resolutionTrace.push({
            step: `${input.runtimeKey}:${scope}:profile`,
            matched: false,
            reason: `Binding ${binding.id} points to a disabled or missing profile.`,
          })
          if (optional) {
            disabledBindingId ??= binding.id
            warnings.push({ code: 'OPTIONAL_PROFILE_UNAVAILABLE', message: 'The matched normalizer binding has no enabled profile; continuing eligible bindings only.' })
          }
          continue
        }

        assertYouTubeRuntimeProfileBinding(input.runtimeKey, profile.profile_key)
        assertNativeIntentProfileBinding(input.runtimeKey, profile)

        try {
          const storedProfile = this.service.normalizeProfile(profile as RuntimeProfile)
          const thinking = resolveRuntimeThinking(storedProfile, getProviderModelCapability({
            provider: storedProfile.provider, model: storedProfile.model,
          }) ?? getCapabilityByModel(storedProfile.model))
          const normalizedProfile = { ...storedProfile, ...thinking.fields }
          const enriched = this.service.enrichProfile(normalizedProfile)
          const capability = embedding
            ? getKnowledgeEmbeddingModelCapability(normalizedProfile.model)
            : enriched.capability
          if (!capability) {
            continue
          }
          return {
            profile: {
              ...normalizedProfile,
              source: 'runtime_profile_binding',
              persisted_profile_id: normalizedProfile.id,
            },
            capability,
            source: 'runtime_profile_binding',
            binding_id: binding.id,
            profile_id: profile.id,
            warnings: [...thinking.warnings, ...enriched.warnings].map((issue) => ({
              code: issue.code,
              message: issue.message,
              field: issue.field,
            })),
            disabled_parameters: enriched.disabled_parameters,
            resolution_trace: resolutionTrace,
          }
        } catch (error) {
          if (error instanceof RuntimeProfileValidationError) {
            warnings.push({
              code: 'RUNTIME_PROFILE_INVALID',
              message: error.message,
            })
            resolutionTrace.push({
              step: `${input.runtimeKey}:${scope}:profile_validation`,
              matched: false,
              reason: error.message,
            })
            continue
          }
          throw error
        }
      }
    }

    if (optional && disabledBindingId) return { profile: null, source: 'runtime_profile_binding',
      binding_id: disabledBindingId, warnings, resolution_trace: resolutionTrace }
    return null
  }
}

export const runtimeProfileResolver = new RuntimeProfileResolver()
