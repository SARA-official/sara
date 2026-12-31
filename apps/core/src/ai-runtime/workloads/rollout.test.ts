import { describe, expect, it, vi } from 'vitest'
import type {
  AIWorkloadResolutionMetadata,
  AIWorkloadShadowComparison,
  ResolvedAIWorkloadRuntime,
} from './types'
import { resolveAIWorkloadWithRollout } from './rollout'

function candidate(
  model: string,
  apiKey: string,
  overrides: Partial<AIWorkloadResolutionMetadata<'chat.primary'>> = {}
): ResolvedAIWorkloadRuntime<'chat.primary'> {
  const metadata: AIWorkloadResolutionMetadata<'chat.primary'> = {
    contract_version: 1,
    catalog_version: '2026-07-18.v1',
    workload: 'chat.primary',
    runtime_key: 'canonical_agent.chat',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    provider: 'openai',
    provider_name: 'openai',
    model,
    credential_alias: 'credential-1',
    source: 'settings_standard',
    max_tokens: null,
    ignored_models: [],
    ...overrides,
  }

  return {
    metadata,
    execution: {
      source: metadata.source,
      tenant_id: metadata.tenant_id,
      user_id: metadata.user_id,
      provider: metadata.provider,
      provider_name: metadata.provider_name,
      model: metadata.model,
      credentialId: metadata.credential_alias,
      apiKey,
      baseURL: 'https://provider.example/v1',
      maxTokens: metadata.max_tokens,
      ignored_models: [],
    },
  }
}

describe('AI workload rollout', () => {
  it('uses only the legacy resolver in legacy mode', async () => {
    const canonical = vi.fn()
    const legacy = candidate('legacy-model', 'legacy-secret')
    const result = await resolveAIWorkloadWithRollout({
      mode: 'legacy',
      legacy: { resolve: async () => legacy },
      canonical: { resolve: canonical },
    })

    expect(result.selected_path).toBe('legacy')
    expect(result.runtime.execution.apiKey).toBe('legacy-secret')
    expect(canonical).not.toHaveBeenCalled()
  })

  it('records redacted mismatches while shadow continues on legacy', async () => {
    const record = vi.fn(
      async (_comparison: AIWorkloadShadowComparison<'chat.primary'>) => undefined
    )
    const result = await resolveAIWorkloadWithRollout({
      mode: 'shadow',
      legacy: { resolve: async () => candidate('legacy-model', 'legacy-secret') },
      canonical: { resolve: async () => candidate('canonical-model', 'canonical-secret') },
      shadowRecorder: { record },
    })

    expect(result.selected_path).toBe('legacy')
    expect(result.runtime.execution.model).toBe('legacy-model')
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'mismatch', mismatch_fields: ['model'] })
    )
    const persisted = JSON.stringify(record.mock.calls[0]?.[0])
    expect(persisted).not.toContain('legacy-secret')
    expect(persisted).not.toContain('canonical-secret')
    expect(persisted).not.toContain('provider.example')
  })

  it('records a bounded error code and keeps serving legacy on canonical failure', async () => {
    const record = vi.fn(
      async (_comparison: AIWorkloadShadowComparison<'chat.primary'>) => undefined
    )
    const error = Object.assign(new Error('secret provider response'), {
      code: 'PROFILE_NOT_FOUND',
    })
    const result = await resolveAIWorkloadWithRollout({
      mode: 'shadow',
      legacy: { resolve: async () => candidate('legacy-model', 'legacy-secret') },
      canonical: {
        resolve: async () => {
          throw error
        },
      },
      shadowRecorder: { record },
    })

    expect(result.runtime.execution.model).toBe('legacy-model')
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'canonical_error',
        canonical: null,
        canonical_error_code: 'PROFILE_NOT_FOUND',
      })
    )
    expect(JSON.stringify(record.mock.calls[0]?.[0])).not.toContain('secret provider response')
  })

  it('uses only canonical resolution after activation', async () => {
    const legacy = vi.fn()
    const canonical = candidate('canonical-model', 'canonical-secret')
    const result = await resolveAIWorkloadWithRollout({
      mode: 'canonical',
      legacy: { resolve: legacy },
      canonical: { resolve: async () => canonical },
    })

    expect(result.selected_path).toBe('canonical')
    expect(result.runtime.execution.model).toBe('canonical-model')
    expect(legacy).not.toHaveBeenCalled()
  })

  it('does not fail the legacy path when shadow persistence is unavailable', async () => {
    const onShadowRecorderError = vi.fn(async () => undefined)
    const result = await resolveAIWorkloadWithRollout({
      mode: 'shadow',
      legacy: { resolve: async () => candidate('same-model', 'legacy-secret') },
      canonical: { resolve: async () => candidate('same-model', 'canonical-secret') },
      shadowRecorder: {
        record: async () => {
          throw Object.assign(new Error('database connection detail'), {
            code: 'SHADOW_LEDGER_UNAVAILABLE',
          })
        },
      },
      onShadowRecorderError,
    })

    expect(result.selected_path).toBe('legacy')
    expect(onShadowRecorderError).toHaveBeenCalledWith('SHADOW_LEDGER_UNAVAILABLE')
  })
})
