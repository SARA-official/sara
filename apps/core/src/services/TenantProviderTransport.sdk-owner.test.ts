import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderAttemptLedger, ProviderAttemptOutcome, ProviderAttemptStart } from '../ai-runtime/usage/providerAttempt'
import type { AIBudgetReservationBoundary } from '../ai-runtime/usage/budget'

const observed = vi.hoisted(() => ({ capture: vi.fn(), fallbackModel: '', resolveCredential: vi.fn() }))
vi.mock('../ai-runtime/gateway/providerPayloadCapture', () => ({
  isProviderPayloadCaptureEnabled: () => true,
  beginProviderPayloadCapture: observed.capture,
  captureProviderResponseCopy: vi.fn(),
  providerPayloadErrorIdentity: () => ({ errorClass: 'Error' }),
}))
vi.mock('./TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({
    resolveAIRuntimeSettings: async () => ({ fallbackModel: observed.fallbackModel }),
  }) },
}))
vi.mock('./AIModelRuntimeResolver', async importOriginal => ({
  ...await importOriginal<typeof import('./AIModelRuntimeResolver')>(),
  aiModelRuntimeResolver: { resolveCredentialForModel: observed.resolveCredential },
}))
// Only credentials/capacity/billing-memory are offline doubles. The factory, gateway,
// failover plan, physical dispatcher and accounting owner below are the real implementations.
vi.mock('../ai-runtime/gateway/capturingProviderClientDispatcher', async importOriginal => {
  const original = await importOriginal<typeof import('../ai-runtime/gateway/capturingProviderClientDispatcher')>()
  return { ...original, createProviderClientDispatcher: (dependencies: any, observer?: any) =>
    original.createProviderClientDispatcher({ ...dependencies,
      capacityAdmission: { acquire: async () => ({ admitted: true, bypassed: false, waitMs: 0,
        release: async () => undefined }) },
      billingMemory: null,
    }, observer) }
})

import { ProviderAttemptAccounting } from '../ai-runtime/usage/ProviderAttemptAccounting'
import { buildChatModelSelection, parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { createProtectedProviderFetch } from './TenantProviderTransport'

const TENANT = '018f08d8-4c8f-7ff0-a33c-3e697eb752c7'
const USER = 'd373b755-19e7-4ace-b087-14fa3ad78f0e'
const CREDENTIAL = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3814'
const PRIMARY_ATTEMPT = '018f08d8-4c8f-7ff0-a33c-3e697eb752c8'

function accountingOwner() {
  const starts: ProviderAttemptStart[] = [], outcomes: ProviderAttemptOutcome[] = []
  const admitted = new Set<string>()
  const ledger: ProviderAttemptLedger = {
    start: vi.fn(async input => {
      if (admitted.has(input.idempotencyKey)) return { attemptId: input.attemptId, duplicate: true }
      admitted.add(input.idempotencyKey); starts.push(input)
      return { attemptId: input.attemptId, duplicate: false }
    }),
    finish: vi.fn(async input => { outcomes.push(input); return { duplicate: false } }),
  }
  const budget: AIBudgetReservationBoundary = {
    reserve: vi.fn(async () => ({ configured: false, mode: 'observe/warn', enforcementActive: false,
      wouldBlock: false, quality: 'unconfigured', reservations: [] })),
    settleActual: vi.fn(async () => []), retainUnknownLiability: vi.fn(async () => []),
    releaseNotDelivered: vi.fn(async () => []), expireStale: vi.fn(async () => 0),
  }
  const now = () => new Date('2026-11-12T12:00:00Z')
  const runtimeIdentity = () => ({ runtimeEnvironment: 'unit', processName: 'sdk-owner-test' })
  const budgetRequired = () => false
  const owner = new ProviderAttemptAccounting({} as never, { ledger, budget, now, runtimeIdentity,
    budgetRequired, newAttemptId: () => PRIMARY_ATTEMPT })
  return { owner, ledger, starts, outcomes, budget, now, runtimeIdentity, budgetRequired }
}

function resolvedCredential(model: string, maxTokens?: number | null) {
  const selection = parseChatModelSelection(model)
  const provider = selection?.provider ?? (model.startsWith('tokenplan/') ? 'tokenplan' : 'qwen')
  return { source: 'operation_override', tenant_id: TENANT, user_id: USER,
    provider: 'openai', provider_name: provider, model: selection?.nativeModel ?? model,
    ...(selection ? { selection_model: model } : {}), credentialId: CREDENTIAL,
    apiKey: 'unit-provider-secret', baseURL: provider === 'tokenplan'
      ? 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
      : 'https://provider.invalid/v1', maxTokens, ignored_models: [] }
}

beforeEach(() => {
  vi.clearAllMocks()
  observed.capture.mockReturnValue(null)
  observed.resolveCredential.mockImplementation(async ({ model, maxTokens }) => resolvedCredential(model, maxTokens))
  observed.fallbackModel = buildChatModelSelection({ credentialId: CREDENTIAL, provider: 'deepseek',
    protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
})

describe('SDK explicit accounting owner handoff', () => {
  it.each([['qwen', 'qwen3.8-flash'], ['tokenplan', 'qwen3.8-flash'],
    ['tokenplan', 'tokenplan/qwen3.8-flash']] as const)(
    'keeps stable admission, physical rows and winning UUID for %s SDK model %s', async (provider, sdkModel) => {
    const fixture = accountingOwner()
    const deps = fixture.owner.createDispatcherAccounting().dependencies
    expect(deps).toMatchObject({ ledger: fixture.ledger, budget: fixture.budget, now: fixture.now,
      runtimeIdentity: fixture.runtimeIdentity, budgetRequired: fixture.budgetRequired })
    const originalExecute = vi.spyOn(fixture.owner, 'execute')
    const raw = { id: 'sdk-response', model: 'deepseek-flash',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_cache_hit_tokens: 12 } }
    let physicalCalls = 0
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit, options?: { tenantId?: string }) => {
      expect(options?.tenantId).toBe(TENANT)
      return ++physicalCalls === 1
        ? new Response(JSON.stringify({ error: { message: 'Your token-plan 1-month quota has been exhausted.' } }),
          { status: 429, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify(raw), { headers: { 'content-type': 'application/json' } })
    })
    const settled = vi.fn((id: string) => {
      expect(fixture.outcomes.find(outcome => outcome.attemptId === id)?.terminalStatus).toBe('succeeded')
    })
    const fetch = createProtectedProviderFetch({ tenantId: TENANT, accountingBoundary: fixture.owner,
      accounting: { actorUserId: USER, provider, credentialId: CREDENTIAL,
        workload: 'knowledge.generation', runtimeKey: 'knowledge.generation',
        logicalRequestId: 'paid-result-request', jobId: 'paid-result-job' },
      policyResolver: { resolveForTenant: vi.fn(async () => null) }, fetchProvider,
      onProviderAttemptSettled: settled })
    const init = { method: 'POST', body: JSON.stringify({ model: sdkModel, max_tokens: 1777,
      temperature: 0.2, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: 'full system' }, { role: 'user', content: 'full source' }] }) }
    const response = await fetch('https://provider.invalid/v1/chat/completions', init)
    expect(await response.json()).toEqual(raw)
    expect(originalExecute).not.toHaveBeenCalled()
    expect(fixture.starts).toHaveLength(2)
    expect(fixture.outcomes).toHaveLength(2)
    expect(fixture.starts[0]).toMatchObject({ attemptId: PRIMARY_ATTEMPT, idempotencyKey: PRIMARY_ATTEMPT,
      logicalRequestId: 'paid-result-request', jobId: 'paid-result-job', resolvedProvider: provider })
    const winner = fixture.starts[1].attemptId
    expect(winner).not.toBe(PRIMARY_ATTEMPT)
    expect(fixture.starts[1]).toMatchObject({ idempotencyKey: `${PRIMARY_ATTEMPT}.fallback.1`,
      parentAttemptId: PRIMARY_ATTEMPT, resolvedProvider: 'deepseek' })
    expect(settled).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledWith(winner)
    expect(observed.capture.mock.calls.map(([identity]) => [identity.attemptId, identity.provider]))
      .toEqual([[PRIMARY_ATTEMPT, provider], [winner, 'deepseek']])
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(observed.resolveCredential.mock.calls.map(([input]) => input.model))
      .toEqual([provider === 'tokenplan' ? 'tokenplan/qwen3.8-flash' : 'qwen3.8-flash', observed.fallbackModel])
    expect(JSON.parse(fetchProvider.mock.calls[0][1].body as string).model).toBe('qwen3.8-flash')
    expect(JSON.parse(fetchProvider.mock.calls[1][1].body as string)).toMatchObject({
      max_tokens: 1777, messages: JSON.parse(init.body).messages })

    // Another claimant gets the SAME primary UUID/key and is denied before another egress.
    settled.mockClear()
    await expect(fetch('https://provider.invalid/v1/chat/completions', init)).rejects.toMatchObject({
      code: 'PROVIDER_ATTEMPT_DUPLICATE' })
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()
    originalExecute.mockRestore()
  })

  it.each(['same', 'tenant', 'credential', 'provider', 'model'] as const)(
    'keeps native primary admission with the exact server binding (%s)', async mismatch => {
      const fixture = accountingOwner()
      observed.resolveCredential.mockImplementation(async ({ model, maxTokens }) => {
        const runtime = resolvedCredential(model, maxTokens)
        if (model === 'qwen3.8-flash') {
          if (mismatch === 'tenant') runtime.tenant_id = 'another-tenant'
          if (mismatch === 'credential') runtime.credentialId = 'another-credential'
          if (mismatch === 'provider') runtime.provider_name = 'openai'
          if (mismatch === 'model') runtime.model = 'another-model'
        }
        return runtime
      })
      let physicalCalls = 0
      const fetchProvider = vi.fn(async () => ++physicalCalls === 1
        ? new Response(JSON.stringify({ error: { message: 'Your token-plan 1-month quota has been exhausted.' } }),
          { status: 429, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }),
          { headers: { 'content-type': 'application/json' } }))
      const settled = vi.fn()
      const fetch = createProtectedProviderFetch({ tenantId: TENANT, accountingBoundary: fixture.owner,
        accounting: { actorUserId: USER, provider: 'qwen', credentialId: CREDENTIAL,
          workload: 'knowledge.generation' }, policyResolver: { resolveForTenant: vi.fn(async () => null) },
        fetchProvider, onProviderAttemptSettled: settled })
      const result = fetch('https://provider.invalid/v1/chat/completions', { method: 'POST',
        body: JSON.stringify({ model: 'qwen3.8-flash', max_tokens: 111,
          messages: [{ role: 'user', content: 'complete prompt' }] }) })
      if (mismatch === 'same') {
        expect((await result).ok).toBe(true)
        expect(fetchProvider).toHaveBeenCalledTimes(2)
        expect(settled).toHaveBeenCalledWith(fixture.starts[1].attemptId)
        // The fallback selector is resolved normally and never re-resolved by native name.
        expect(observed.resolveCredential.mock.calls.map(([input]) => input.model))
          .toEqual(['qwen3.8-flash', observed.fallbackModel])
      } else {
        await expect(result).rejects.toMatchObject({ code: 'SDK_PRIMARY_CREDENTIAL_BINDING_CHANGED' })
        expect(fixture.starts).toHaveLength(0)
        expect(fetchProvider).not.toHaveBeenCalled()
        expect(settled).not.toHaveBeenCalled()
      }
    })

  it('derives distinct, reproducible alternate UUIDs from the owner primary', () => {
    const fixture = accountingOwner()
    const chain = () => {
      const handoff = fixture.owner.createDispatcherAccounting()
      return [handoff.dependencies.newAttemptId!(), handoff.dependencies.newAttemptId!(),
        handoff.dependencies.newAttemptId!()]
    }
    const ids = chain()
    expect(ids[0]).toBe(PRIMARY_ATTEMPT)
    expect(new Set(ids).size).toBe(3)
    expect(chain()).toEqual(ids)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
