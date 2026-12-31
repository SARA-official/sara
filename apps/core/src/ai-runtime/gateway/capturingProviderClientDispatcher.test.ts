import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), begin: vi.fn(), enabled: vi.fn(), receipt: vi.fn(), finish: vi.fn(),
}))
vi.mock('../../services/providerEgress', () => ({ providerFetch: mocks.fetch }))
vi.mock('./providerPayloadCapture', () => ({
  beginProviderPayloadCapture: mocks.begin,
  isProviderPayloadCaptureEnabled: mocks.enabled,
  captureProviderResponseCopy: vi.fn(),
  providerPayloadErrorIdentity: () => ({ errorClass: 'Error' }),
}))
// Exercise the capture transport seam without credentials, ledger, retries, or any provider.
vi.mock('./ProviderClientDispatcher', () => ({
  ProviderClientDispatcher: class {
    constructor(private readonly dependencies: any) {}
    async call(input: any) {
      return this.dependencies.fetchProvider('https://provider.invalid/messages?credential=NEVER_RECORD', {
        body: JSON.stringify(input.providerRequest.request), headers: { authorization: 'NEVER_RECORD' },
      }, { attemptId: this.dependencies.newAttemptId() })
    }
  },
}))

import { createProviderClientDispatcher } from './capturingProviderClientDispatcher'

const input = (repair = false) => ({ providerRequest: { provider: 'test', protocol: 'anthropic_messages',
  request: { model: 'model', messages: [{ content: '<known_memory>TEST owner text</known_memory><candidates>TEST</candidates>' }] },
  sanitized_request_summary: {} }, runtime_context: { tenant_id: 'tenant', user_id: 'user', run_id: 'run',
  thread_id: 'thread', runtime_key: 'canonical_agent.chat', metadata: { workload: 'chat.memory_pass',
    logical_request_id: repair ? 'pass:schema-repair' : 'pass:initial', ...(repair ? { tool_round: 2 } : {}) } } }) as any

beforeEach(() => {
  vi.clearAllMocks()
  mocks.enabled.mockReturnValue(true)
  mocks.begin.mockReturnValue({ active: true, requestReceipt: mocks.receipt, finish: mocks.finish })
  mocks.receipt.mockResolvedValue({ requestFile: '/existing/run/attempt.request.json', sha256: 'physical-hash', bytes: 150 })
  mocks.fetch.mockResolvedValue(new Response('{}'))
})

describe('canonical capture reference observer', () => {
  it.each([false, true])('awaits the complete request write and pointer persistence before fetch (repair=%s)', async repair => {
    let complete!: (value: unknown) => void
    let persisted!: () => void
    mocks.receipt.mockReturnValue(new Promise(resolve => { complete = resolve }))
    const observer = vi.fn((_capture: unknown) => new Promise<void>(resolve => { persisted = resolve }))
    const result = createProviderClientDispatcher({}, observer).call(input(repair))
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(observer).not.toHaveBeenCalled()
    const storedRequest = { requestFile: '/existing/request.json', sha256: 'exact-wire-hash', bytes: 150 }
    complete(storedRequest)
    await vi.waitFor(() => expect(observer).toHaveBeenCalledOnce())
    expect(mocks.fetch).not.toHaveBeenCalled()
    const captured = observer.mock.calls[0]![0] as any
    expect(captured).toMatchObject({ status: 'stored', storedRequest,
      identity: { tenantId: 'tenant', runId: 'run', threadId: 'thread',
        logicalRequestId: repair ? 'pass:schema-repair' : 'pass:initial', toolRound: repair ? 2 : null } })
    expect(JSON.stringify(captured)).not.toContain('TEST owner text')
    expect(JSON.stringify(captured)).not.toContain('NEVER_RECORD')
    persisted()
    await result
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.begin.mock.calls[0]![1]).toContain('<known_memory>')
    expect(mocks.begin.mock.calls[0]![1]).toContain('<candidates>')
  })

  it.each(['anthropic_messages', 'openai_responses', 'openai_chat_completions'])(
    'observes the canonical physical capture independently of protocol %s', async protocol => {
      const request = input()
      request.providerRequest.protocol = protocol
      const observer = vi.fn().mockResolvedValue(undefined)
      await createProviderClientDispatcher({}, observer).call(request)
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ status: 'stored',
        storedRequest: expect.objectContaining({ sha256: 'physical-hash' }) }))
      expect(mocks.fetch).toHaveBeenCalledOnce()
    })

  it.each([true, false])('records explicit absent capture with no false pointer (enabled=%s)', async enabled => {
    mocks.enabled.mockReturnValue(enabled)
    mocks.receipt.mockResolvedValue(null)
    const observer = vi.fn().mockResolvedValue(undefined)
    await createProviderClientDispatcher({}, observer).call(input())
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ status: enabled ? 'unavailable' : 'disabled', storedRequest: null }))
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })

  it('keeps the existing provider failure after persisting its capture pointer', async () => {
    const failure = new Error('provider failed')
    mocks.fetch.mockRejectedValue(failure)
    const observer = vi.fn().mockResolvedValue(undefined)
    await expect(createProviderClientDispatcher({}, observer).call(input())).rejects.toBe(failure)
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ status: 'stored' }))
    expect(mocks.finish).toHaveBeenCalledWith({ errorClass: 'Error' })
  })

  it('stops before egress when the explicit observer rejects the lease/persistence fence', async () => {
    const failure = new Error('memory pass lease lost')
    const observer = vi.fn().mockRejectedValue(failure)
    await expect(createProviderClientDispatcher({}, observer).call(input())).rejects.toBe(failure)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.finish).toHaveBeenCalledWith({errorClass:'Error'})
  })

  it('reports a failed capture receipt as unavailable while retaining the explicit fence', async () => {
    mocks.receipt.mockRejectedValue(new Error('capture unavailable'))
    const observer = vi.fn().mockResolvedValue(undefined)
    await createProviderClientDispatcher({}, observer).call(input())
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({status:'unavailable',storedRequest:null}))
    expect(mocks.fetch).toHaveBeenCalledOnce()
  })
})
