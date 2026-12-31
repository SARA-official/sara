import type { Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import {
  AIModelRuntimeResolver,
  toSafeAIWorkloadResolutionMetadata,
  type ResolveRuntimeInput,
  type AIModelCredentialMode,
  type ResolvedAIModelRuntime,
} from '../../services/AIModelRuntimeResolver'
import { platformControlSettingsService } from '../../settings/PlatformControlSettingsService'
import { decideWorkloadModel } from '../model-policy/modelPolicy'
import { AI_WORKLOAD_CATALOG_VERSION, getAIWorkloadDefinition, type AIWorkloadKey } from './catalog'
import { resolveAIWorkloadWithRollout } from './rollout'
import type {
  AIWorkloadRolloutMode,
  AIWorkloadShadowComparison,
  ResolvedAIWorkloadRuntime,
} from './types'

export interface AIWorkloadRolloutSetting {
  mode: AIWorkloadRolloutMode
  catalog_version: string | number
}

interface RuntimeResolverPort {
  resolveRuntime<TMode extends AIModelCredentialMode = 'plaintext'>(
    input: ResolveRuntimeInput<TMode>
  ): Promise<ResolvedAIModelRuntime<TMode>>
  resolveNamedWorkload<
    TKey extends AIWorkloadKey,
    TMode extends AIModelCredentialMode = 'plaintext',
  >(input: {
    credentialMode?: TMode
    workload: TKey
    userId: string | null
    tenantId?: string | null
    agentId?: string | null
    overrideModel?: string | null
    overrideSource?: ResolveRuntimeInput['overrideSource']
    allowEnvironmentFallback?: boolean
    maxTokens?: number | null
  }): Promise<ResolvedAIWorkloadRuntime<TKey, TMode>>
}

interface RolloutSettingPort {
  get<T>(key: 'ai.workload_rollout'): Promise<{ value: T } | null>
}

export function normalizeAIWorkloadRolloutSetting(value: unknown): AIWorkloadRolloutSetting {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const mode = row.mode
  if (mode !== 'legacy' && mode !== 'shadow' && mode !== 'canonical') {
    return { mode: 'shadow', catalog_version: AI_WORKLOAD_CATALOG_VERSION }
  }
  return {
    mode,
    catalog_version:
      typeof row.catalog_version === 'string' || typeof row.catalog_version === 'number'
        ? row.catalog_version
        : AI_WORKLOAD_CATALOG_VERSION,
  }
}

function parityFor(
  comparison: AIWorkloadShadowComparison
):
  | 'exact'
  | 'provider_mismatch'
  | 'model_mismatch'
  | 'runtime_key_mismatch'
  | 'credential_mismatch'
  | 'canonical_error' {
  if (comparison.outcome === 'match') return 'exact'
  if (comparison.outcome === 'canonical_error') return 'canonical_error'
  if (comparison.mismatch_fields.includes('credential_alias')) return 'credential_mismatch'
  if (
    comparison.mismatch_fields.includes('provider') ||
    comparison.mismatch_fields.includes('provider_name')
  ) {
    return 'provider_mismatch'
  }
  if (comparison.mismatch_fields.includes('model')) return 'model_mismatch'
  return 'runtime_key_mismatch'
}

type ResolveAIWorkloadInput<
  TKey extends AIWorkloadKey,
  TMode extends AIModelCredentialMode = 'plaintext',
> = {
  credentialMode?: TMode
  workload: TKey
  userId: string | null
  tenantId?: string | null
  agentId?: string | null
  legacyRuntimeKey?: string | null
  overrideModel?: string | null
  overrideSource?: ResolveRuntimeInput['overrideSource']
  allowEnvironmentFallback?: boolean
  maxTokens?: number | null
  requestId?: string | null
}

/**
 * Persistence-backed coordinated workload resolver. Shadow always serves the legacy candidate.
 *
 * This is the single door every service walks through to get a model, and the single place the
 * model-resolution policy is applied — see `../model-policy/modelPolicy.ts` for the order and
 * why it lives here rather than in each service.
 */
export class PersistentAIWorkloadResolver {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as Kysely<any>,
    private readonly runtimeResolver: RuntimeResolverPort = new AIModelRuntimeResolver(),
    private readonly rolloutSettings: RolloutSettingPort = platformControlSettingsService
  ) {}

  async resolve<TKey extends AIWorkloadKey>(
    input: ResolveAIWorkloadInput<TKey, 'metadata'> & { credentialMode: 'metadata' }
  ): Promise<ResolvedAIWorkloadRuntime<TKey, 'metadata'>>
  async resolve<TKey extends AIWorkloadKey>(
    input: ResolveAIWorkloadInput<TKey>
  ): Promise<ResolvedAIWorkloadRuntime<TKey>>
  async resolve<TKey extends AIWorkloadKey, TMode extends 'plaintext' | 'transport'>(
    input: ResolveAIWorkloadInput<TKey, TMode>
  ): Promise<ResolvedAIWorkloadRuntime<TKey, TMode>>
  async resolve<TKey extends AIWorkloadKey, TMode extends AIModelCredentialMode = 'plaintext'>(
    input: ResolveAIWorkloadInput<TKey, TMode>
  ): Promise<ResolvedAIWorkloadRuntime<TKey, TMode>> {
    if (!input.userId && (!input.tenantId || !input.agentId || !input.requestId)) {
      throw new Error('Headless workload resolution requires tenant, AI employee, and request.')
    }
    const setting = normalizeAIWorkloadRolloutSetting(
      (await this.rolloutSettings.get<AIWorkloadRolloutSetting>('ai.workload_rollout'))?.value
    )
    const definition = getAIWorkloadDefinition(input.workload)
    const legacyRuntimeKey = input.legacyRuntimeKey?.trim() || definition.runtime_key
    /*
     * The one place the model-resolution policy is applied. A caller that supplies its own model
     * still wins; a caller that supplies nothing gets the workload's stored setting.
     */
    const policyDecision = decideWorkloadModel(input.overrideModel)
    /*
     * `?? input.overrideModel` keeps a caller candidate the policy could not use — a stale
     * historical id, say — visible to `AIModelRuntimeResolver`, which is what records it in
     * `ignored_models`. Dropping it here would resolve identically and silently lose the only
     * signal that a caller is still sending a retired model id.
     */
    const shared = {
      ...(input.credentialMode ? { credentialMode: input.credentialMode } : {}),
      userId: input.userId,
      tenantId: input.tenantId,
      agentId: input.agentId,
      overrideModel: policyDecision.model ?? input.overrideModel ?? null,
      overrideSource: input.overrideSource,
      allowEnvironmentFallback: input.allowEnvironmentFallback,
      maxTokens: input.maxTokens,
    }
    const decision = await resolveAIWorkloadWithRollout<TKey, TMode>({
      mode: setting.mode,
      legacy: {
        resolve: async () => {
          const execution = await this.runtimeResolver.resolveRuntime<TMode>({
            ...shared,
            runtimeKey: legacyRuntimeKey,
          })
          return {
            execution,
            metadata: toSafeAIWorkloadResolutionMetadata({
              workload: input.workload,
              runtimeKey: legacyRuntimeKey,
              runtime: execution,
            }),
          }
        },
      },
      canonical: {
        resolve: () =>
          this.runtimeResolver.resolveNamedWorkload<TKey, TMode>({
            workload: input.workload,
            ...shared,
          }),
      },
      shadowRecorder: {
        record: (comparison) => this.recordShadow(comparison, input.requestId),
      },
    })
    // Guard against activating code with a stale persisted catalog decision.
    if (
      setting.mode === 'canonical' &&
      String(setting.catalog_version) !== AI_WORKLOAD_CATALOG_VERSION
    ) {
      const error = new Error('Canonical workload rollout catalog version is stale.')
      Object.assign(error, { code: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH' })
      throw error
    }
    if (
      decision.runtime.metadata.runtime_key !== definition.runtime_key &&
      setting.mode === 'canonical'
    ) {
      const error = new Error('Canonical workload resolution selected an unexpected runtime key.')
      Object.assign(error, { code: 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH' })
      throw error
    }
    return decision.runtime
  }

  private async recordShadow<TKey extends string>(
    comparison: AIWorkloadShadowComparison<TKey>,
    requestId?: string | null
  ): Promise<void> {
    await this.db
      .insertInto('ai_workload_resolution_event')
      .values({
        tenant_id: comparison.tenant_id,
        actor_user_id: comparison.user_id,
        request_id: requestId ?? null,
        workload: comparison.workload,
        catalog_version: comparison.catalog_version,
        rollout_mode: 'shadow',
        selected_path: 'legacy',
        parity: parityFor(comparison),
        legacy_runtime_key: comparison.legacy.runtime_key,
        canonical_runtime_key: comparison.canonical?.runtime_key ?? null,
        legacy_provider: comparison.legacy.provider_name,
        canonical_provider: comparison.canonical?.provider_name ?? null,
        legacy_model: comparison.legacy.model,
        canonical_model: comparison.canonical?.model ?? null,
        legacy_credential_id: comparison.legacy.credential_alias,
        canonical_credential_id: comparison.canonical?.credential_alias ?? null,
        legacy_profile_id: null,
        canonical_profile_id: null,
        error_code: comparison.canonical_error_code,
      })
      .execute()
  }
}

export const persistentAIWorkloadResolver = new PersistentAIWorkloadResolver()
