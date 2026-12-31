import { TenantEffectiveAISettingsResolver } from '../../services/TenantEffectiveAISettingsResolver'
import { buildChatModelSelection } from '../capabilities/modelRegistry'
import { ProviderCallError, isFailoverEligibleProviderError } from './ProviderClientDispatcher'
import { describe, expect, it, vi } from 'vitest'
import { testResolvedProfile } from '../testHelpers'
import type { SaraToolRuntimeContext } from '../tools'
import { classifyProviderFailure } from '../usage/providerKeyIssue'
import { createProfileFailoverPlan, logProviderFailover, resolveWorkspaceFallbackModel, type ProviderBinding } from './profileFailover'
import type { ProviderRequest } from './types'

const primary = () =>
  testResolvedProfile(
    { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' },
    { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
  )

const stubRequest: ProviderRequest = {
  provider: 'stub',
  protocol: 'stub',
  request: {},
  sanitized_request_summary: {},
}

const runtimeContext: SaraToolRuntimeContext = {
  tenant_id: 'tenant_1',
  user_id: 'user_1',
  runtime_key: 'uconnector.setup_assistant',
  lane: 'settings.uconnector',
  trace_id: '00000000-0000-0000-0000-000000000010',
  metadata: { job_id: 'setup_run_9' },
}

describe('createProfileFailoverPlan', () => {
  it('builds a plan bound to the registry model, without building the request up front', async () => {
    const buildRequest = vi.fn(() => stubRequest)
    const plan = await createProfileFailoverPlan({
      requestedFallbackModel: 'qwen3.8-max',
      profile: primary(),
      hasTools: false,
      buildRequest,
    })

    expect(plan?.fallbackModel).toBe('qwen3.8-max')
    // A call that succeeds must pay nothing for having a fallback configured.
    expect(buildRequest).not.toHaveBeenCalled()
  })

  it('hands the caller the rebound binding only when the request is actually built', async () => {
    const seen: string[] = []
    const plan = await createProfileFailoverPlan({
      requestedFallbackModel: '  Qwen3.8-Max  ',
      profile: primary(),
      hasTools: false,
      buildRequest: (binding) => {
        seen.push(binding.profile.capability.model, binding.adapter.protocol)
        return stubRequest
      },
    })

    await plan?.buildRequest()
    expect(seen).toEqual(['qwen3.8-max', 'openai_chat_completions'])
  })

  it('refuses a fallback that names the model this call is already bound to', async () => {
    expect(
      await createProfileFailoverPlan({
        requestedFallbackModel: '  DeepSeek-V4-Flash  ',
        profile: primary(),
        hasTools: false,
        buildRequest: () => stubRequest,
      })
    ).toBeNull()
  })

  it('refuses a fallback that is not in the capability registry', async () => {
    // Without a capability there is no adapter and no protocol, so there is nothing to call.
    expect(
      await createProfileFailoverPlan({
        requestedFallbackModel: 'provider-discovered-random-id',
        profile: primary(),
        hasTools: false,
        buildRequest: () => stubRequest,
      })
    ).toBeNull()
  })

  it('returns no plan when the workspace configured no fallback', async () => {
    for (const requestedFallbackModel of [null, undefined, '   ']) {
      expect(
        await createProfileFailoverPlan({
          requestedFallbackModel,
          profile: primary(),
          hasTools: false,
          buildRequest: () => stubRequest,
        })
      ).toBeNull()
    }
  })
})

describe('Token Plan quota uses the same failover for every workload', () => {
  const quotaMessage = 'Your token-plan 1-month quota has been exhausted. The quota will reset at 11-16 16:00:00 UTC.'
  it.each(['tokenplan', 'qwen'] as const)('keeps %s primary and uses the global DeepSeek setting as its one alternate', async provider => {
    const profile = testResolvedProfile({ provider, model: provider === 'qwen' ? 'qwen3.8-flash' : 'tokenplan/deepseek-v4.1-flash-1017',
      protocol: 'openai_chat_completions', max_tokens: 12345 }, { provider, protocol: 'openai_chat_completions' })
    const unchanged = structuredClone(profile)
    const selection = buildChatModelSelection({ credentialId: 'deepseek-credential', provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    const resolve = vi.fn().mockResolvedValue({ fallbackModel: selection, auxiliaryFallbackModel: 'qwen3.8-max' })
    const read = vi.spyOn(TenantEffectiveAISettingsResolver, 'forDatabase').mockReturnValue({
      resolveAIRuntimeSettings: resolve,
    } as unknown as TenantEffectiveAISettingsResolver)
    try {
      const error = Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Provider rejected', 429),
        { providerDetail: { message: quotaMessage } })
      expect(isFailoverEligibleProviderError(error, provider)).toBe(true)
      const build = vi.fn((binding: ProviderBinding) => ({ ...stubRequest, provider: binding.profile.capability.provider }))
      const fallback = await resolveWorkspaceFallbackModel(profile.profile.tenant_id)
      const plan = await createProfileFailoverPlan({ profile, requestedFallbackModel: fallback,
        hasTools: false, buildRequest: build })
      expect(resolve).toHaveBeenCalledWith(profile.profile.tenant_id)
      expect(fallback).toBe(selection)
      expect(plan?.fallbackModel).toBe(selection)
      expect(build).not.toHaveBeenCalled()
      expect(await plan?.buildRequest()).toMatchObject({ provider: 'deepseek' })
      expect(build.mock.calls[0][0].profile.profile.max_tokens).toBe(12345)
      expect(build.mock.calls[0][0].profile.profile.runtime_flags).toEqual(profile.profile.runtime_flags)
      expect(profile).toEqual(unchanged)
      // The next logical request still starts on the unchanged primary after quota resets.
      expect(profile.capability.provider).toBe(provider)
    } finally { read.mockRestore() }
  })
  it('keeps transient 429 throttling on the selected model', () => {
    const error = Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Rejected', 429), {
      providerDetail: { message: 'retry in 1s' },
    })

    expect(isFailoverEligibleProviderError(error, 'qwen')).toBe(false)
  })

  it('allows failover for HTTP 403 content inspection and classifies it separately from quota', () => {
    const error = Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Rejected', 403), {
      providerDetail: { errorStatus: 'data_inspection_failed', message: quotaMessage },
    })

    expect(isFailoverEligibleProviderError(error, 'qwen')).toBe(true)
    expect(classifyProviderFailure(error, 'qwen')?.reason).toBe('data_inspection_failed')
  })
})

describe('logProviderFailover', () => {
  it('names both models, the workload and the job, and never the provider error text', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      logProviderFailover({
        runtime_context: runtimeContext,
        workload: 'uconnector.setup_assistant',
        info: {
          primaryModel: 'deepseek-v4-flash',
          fallbackModel: 'qwen3.8-max',
          reason: 'PROVIDER_TIMEOUT', httpStatus: null,
          primaryErrorMessage: 'PROVIDER_TIMEOUT upstream said key sk-live-should-never-appear',
        },
      })

      expect(warn).toHaveBeenCalledTimes(1)
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        tenant_id: 'tenant_1',
        workload: 'uconnector.setup_assistant',
        job_id: 'setup_run_9',
        primary_model: 'deepseek-v4-flash',
        fallback_model: 'qwen3.8-max',
        reason: 'PROVIDER_TIMEOUT',
      })
      // The private detail stays in the attempt ledger. An operator line that leaks the
      // provider's own message is how a key or a customer payload ends up in a log.
      expect(JSON.stringify(fields)).not.toContain('sk-live-should-never-appear')
      expect(fields).not.toHaveProperty('primaryErrorMessage')
    } finally {
      warn.mockRestore()
    }
  })

  it('reports a missing job id as null rather than inventing one', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      logProviderFailover({
        runtime_context: { ...runtimeContext, metadata: undefined },
        workload: 'toolbroker.opportunity_query_planning',
        info: {
          primaryModel: 'deepseek-v4-flash',
          fallbackModel: 'qwen3.8-max',
          reason: 'PROVIDER_HTTP_ERROR', httpStatus: 503,
          primaryErrorMessage: 'PROVIDER_HTTP_ERROR (HTTP 503)',
        },
      })

      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({ job_id: null, http_status: 503 })
    } finally {
      warn.mockRestore()
    }
  })
})
