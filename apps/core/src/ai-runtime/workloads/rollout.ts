import type { AIModelCredentialMode } from '../../services/AIModelRuntimeResolver'
import { AI_WORKLOAD_CONTRACT_VERSION } from './types'
import type {
  AIWorkloadCandidateResolver,
  AIWorkloadResolutionMetadata,
  AIWorkloadResolutionMismatchField,
  AIWorkloadRolloutDecision,
  AIWorkloadRolloutMode,
  AIWorkloadShadowComparison,
  AIWorkloadShadowRecorder,
} from './types'

const COMPARISON_FIELDS = [
  'runtime_key',
  'provider',
  'provider_name',
  'model',
  'credential_alias',
  'source',
  'max_tokens',
] as const satisfies ReadonlyArray<AIWorkloadResolutionMismatchField>

export function compareAIWorkloadResolutionMetadata<TKey extends string>(
  legacy: AIWorkloadResolutionMetadata<TKey>,
  canonical: AIWorkloadResolutionMetadata<TKey>
): ReadonlyArray<AIWorkloadResolutionMismatchField> {
  return COMPARISON_FIELDS.filter((field) => legacy[field] !== canonical[field])
}

function safeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String((error as { code?: unknown }).code || '').trim()
    if (/^[A-Z0-9_]{1,80}$/.test(code)) return code
  }
  return 'CANONICAL_RESOLUTION_FAILED'
}

export async function resolveAIWorkloadWithRollout<
  TKey extends string,
  TMode extends AIModelCredentialMode = 'plaintext',
>(input: {
  mode: AIWorkloadRolloutMode
  legacy: AIWorkloadCandidateResolver<TKey, TMode>
  canonical: AIWorkloadCandidateResolver<TKey, TMode>
  shadowRecorder?: AIWorkloadShadowRecorder<TKey> | null
  onShadowRecorderError?: ((errorCode: string) => void | Promise<void>) | null
}): Promise<AIWorkloadRolloutDecision<TKey, TMode>> {
  if (input.mode === 'legacy') {
    return {
      mode: input.mode,
      selected_path: 'legacy',
      runtime: await input.legacy.resolve(),
    }
  }

  if (input.mode === 'canonical') {
    return {
      mode: input.mode,
      selected_path: 'canonical',
      runtime: await input.canonical.resolve(),
    }
  }

  const legacy = await input.legacy.resolve()
  let comparison: AIWorkloadShadowComparison<TKey>

  try {
    const canonical = await input.canonical.resolve()
    const mismatchFields = compareAIWorkloadResolutionMetadata(legacy.metadata, canonical.metadata)
    comparison = {
      contract_version: AI_WORKLOAD_CONTRACT_VERSION,
      catalog_version: canonical.metadata.catalog_version,
      workload: canonical.metadata.workload,
      tenant_id: canonical.metadata.tenant_id,
      user_id: canonical.metadata.user_id,
      selected_path: 'legacy',
      outcome: mismatchFields.length === 0 ? 'match' : 'mismatch',
      mismatch_fields: mismatchFields,
      legacy: legacy.metadata,
      canonical: canonical.metadata,
      canonical_error_code: null,
    }
  } catch (error) {
    comparison = {
      contract_version: AI_WORKLOAD_CONTRACT_VERSION,
      catalog_version: legacy.metadata.catalog_version,
      workload: legacy.metadata.workload,
      tenant_id: legacy.metadata.tenant_id,
      user_id: legacy.metadata.user_id,
      selected_path: 'legacy',
      outcome: 'canonical_error',
      mismatch_fields: [],
      legacy: legacy.metadata,
      canonical: null,
      canonical_error_code: safeErrorCode(error),
    }
  }

  try {
    await input.shadowRecorder?.record(comparison)
  } catch (error) {
    try {
      await input.onShadowRecorderError?.(safeErrorCode(error))
    } catch {
      // Shadow observability must never change the legacy execution path.
    }
  }
  return { mode: 'shadow', selected_path: 'legacy', runtime: legacy }
}
