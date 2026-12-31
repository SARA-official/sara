import { describe, it, expect, vi, beforeEach } from 'vitest'

var mockDb: any
var mockStore: any
var mockMessage: any
var mockTriageSettings: any
const mockReleaseSpamLease = vi.fn()
const mockImmediateDispatch = vi.fn()
vi.mock('../../heartbeat/immediateEmailDispatch', () => ({
  dispatchImmediateEmail: (...args: any[]) => mockImmediateDispatch(...args),
}))

vi.mock('../../config/database', () => ({
  getDatabase: () => mockDb,
}))

vi.mock('../../heartbeat/config', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    createHeartbeatConfig: () => ({
      retryScheduleSeconds: [0, 30, 120],
      maxAttempts: 5,
    }),
  }
})

vi.mock('../../heartbeat/pipelineRunStore', () => ({
  createPipelineRunStore: () => mockStore,
}))

vi.mock('../../heartbeat/lease', () => ({
  releaseSpamLease: (...args: any[]) => mockReleaseSpamLease(...args),
}))

vi.mock('../../services/EmailTriageService', () => ({
  emailTriageService: {
    getEffectiveSettings: vi.fn(async () => mockTriageSettings),
  },
}))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getValidAccessToken: vi.fn(async () => {
      throw new Error('provider access unavailable')
    }),
  },
}))

vi.mock('../../services/EmailSenderPolicyService', () => ({
  emailSenderPolicyService: {
    resolvePolicyForSender: vi.fn(async () => ({
      sender_email_norm: 'sender@example.com',
      action: null,
      reason: null,
      source: null,
      policy_id: null,
    })),
  },
}))

import { executeEmailSpamScan } from '../../heartbeat/executors/emailSpamExecutor'

describe('Spam executor', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    mockTriageSettings = {
      enabled: true,
      ai_step_enabled: false,
      rspamd_enabled: false,
      ai_employee_id: null,
      ai_model_mode: 'custom',
      ai_model: '',
      spam_threshold: 85,
      urgent_threshold: 75,
      important_threshold: 70,
      feed_limit: 50,
    }

    mockMessage = {
      id: 'msg-1',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      subject: 'Urgent transfer now',
      snippet: 'Claim now',
      body_text: null,
      thread_id: null,
      source_account_id: 'acc-1',
      source_object_id: 'obj-1',
      source_provider: 'imap',
      from_addr: null,
      to_addrs: [],
      cc_addrs: [],
      received_at: new Date(),
      raw: null,
      flags: {},
    }

    const selectBuilder: any = {
      selectAll: vi.fn(() => selectBuilder),
      where: vi.fn(() => selectBuilder),
      executeTakeFirst: vi.fn(async () => mockMessage),
    }

    const updateBuilder: any = {
      set: vi.fn(() => updateBuilder),
      where: vi.fn(() => updateBuilder),
      execute: vi.fn(async () => []),
    }

    mockDb = {
      selectFrom: vi.fn(() => selectBuilder),
      updateTable: vi.fn(() => updateBuilder),
    }

    mockStore = {
      claimSpamScan: vi.fn(async () => ({
        claimed: true,
        reason: 'new',
        run_id: 'run-1',
        attempt: 1,
      })),
      markSuccess: vi.fn(async () => true),
      markError: vi.fn(async () => true),
    }
  })

  it('processes spam scan success path', async () => {
    const result = await executeEmailSpamScan({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(result.is_spam).toBe(true)
    expect(mockStore.claimSpamScan).toHaveBeenCalledTimes(1)
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockReleaseSpamLease).toHaveBeenCalledTimes(1)
    expect(mockImmediateDispatch).toHaveBeenCalledWith({
      db: mockDb, tenantId: 'tenant-1', messageId: 'msg-1', lane: 'email.gate',
    })
    expect(mockReleaseSpamLease.mock.invocationCallOrder[0]).toBeLessThan(
      mockImmediateDispatch.mock.invocationCallOrder[0]
    )
  })

  it.each([
    ['transport failure', () => Promise.reject(new Error('Rspamd unavailable')), 'transport_error'],
    [
      'HTTP 5xx',
      () => Promise.resolve(new Response('upstream failure', { status: 503 })),
      'http_error',
    ],
  ])(
    'uses deterministic fallback when Rspamd has a %s',
    async (_label, responseFactory, reason) => {
      mockTriageSettings.rspamd_enabled = true
      vi.stubGlobal('fetch', vi.fn(responseFactory))

      const result = await executeEmailSpamScan({
        data: {
          tenant_id: 'tenant-1',
          item_id: 'msg-1',
          worker_id: 'worker-1',
        },
        log: vi.fn(),
      } as any)

      expect(result).toMatchObject({ success: true, is_spam: true })
      expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
      expect(mockStore.markError).not.toHaveBeenCalled()
      expect(mockReleaseSpamLease).toHaveBeenCalledWith(
        mockDb,
        'tenant-1',
        'msg-1',
        'worker-1',
        true
      )

      const update = mockDb.updateTable().set.mock.calls[0][0]
      expect(update.spam_error).toBeNull()
      expect(update.flags.spam_score).toBe(100)
      expect(update.flags.spam_fallback).toMatchObject({
        classifier: 'heartbeat-v1',
        reason,
      })
      expect(update.flags.spam_fallback.error).toBeUndefined()
      expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('Rspamd unavailable')
      expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('upstream failure')
    }
  )

  it('uses content-free invalid_response fallback for invalid JSON', async () => {
    mockTriageSettings.rspamd_enabled = true
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('secret malformed rspamd body', { status: 200 })))
    )

    const result = await executeEmailSpamScan({
      data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)

    expect(result).toMatchObject({ success: true, is_spam: true })
    const update = mockDb.updateTable().set.mock.calls[0][0]
    expect(update.flags.spam_fallback).toEqual({
      classifier: 'heartbeat-v1',
      reason: 'invalid_response',
    })
    expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('secret malformed rspamd body')
  })

  it.each([
    ['null', null],
    ['array', ['secret response content']],
    ['empty object', {}],
    ['empty default object', { default: {} }],
  ])(
    'uses invalid_response fallback for a valid JSON %s with no result fields',
    async (_label, body) => {
      mockTriageSettings.rspamd_enabled = true
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 })))
      )

      const result = await executeEmailSpamScan({
        data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
        log: vi.fn(),
      } as any)

      expect(result).toMatchObject({ success: true, is_spam: true })
      const update = mockDb.updateTable().set.mock.calls[0][0]
      expect(update.flags.spam_fallback).toEqual({
        classifier: 'heartbeat-v1',
        reason: 'invalid_response',
      })
      expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('secret response content')
    }
  )

  it('uses deterministic fallback when the Rspamd request is aborted by its timeout', async () => {
    vi.useFakeTimers()
    mockTriageSettings.rspamd_enabled = true
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('secret upstream response', 'AbortError'))
            })
          })
      )
    )

    try {
      const resultPromise = executeEmailSpamScan({
        data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
        log: vi.fn(),
      } as any)
      await vi.advanceTimersByTimeAsync(8000)
      const result = await resultPromise

      expect(result).toMatchObject({ success: true, is_spam: true })
      const update = mockDb.updateTable().set.mock.calls[0][0]
      expect(update.flags.spam_fallback).toMatchObject({
        classifier: 'heartbeat-v1',
        reason: 'timeout',
      })
      expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('secret upstream response')
      expect(mockStore.markError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears stale rspamd diagnostics when a successful rescan falls back previously', async () => {
    mockTriageSettings.rspamd_enabled = true
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('Rspamd unavailable')))
    )
    await executeEmailSpamScan({
      data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)
    mockMessage.flags = mockDb.updateTable().set.mock.calls.at(-1)[0].flags

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ score: 0, required_score: 5, action: 'no action' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      )
    )
    await executeEmailSpamScan({
      data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)
    const update = mockDb.updateTable().set.mock.calls.at(-1)[0]
    expect(update.flags.spam_fallback).toBeUndefined()
    expect(update.flags.rspamd).toBeDefined()
  })

  it('clears stale fallback diagnostics when a later Rspamd failure occurs', async () => {
    mockTriageSettings.rspamd_enabled = true
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ score: 0, required_score: 5, action: 'no action' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      )
    )
    await executeEmailSpamScan({
      data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)
    mockMessage.flags = mockDb.updateTable().set.mock.calls.at(-1)[0].flags

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('secret transport detail')))
    )
    await executeEmailSpamScan({
      data: { tenant_id: 'tenant-1', item_id: 'msg-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)
    const update = mockDb.updateTable().set.mock.calls.at(-1)[0]
    expect(update.flags.rspamd).toBeUndefined()
    expect(update.flags.spam_fallback).toMatchObject({
      classifier: 'heartbeat-v1',
      reason: 'transport_error',
    })
    expect(JSON.stringify(update.flags.spam_fallback)).not.toContain('secret transport detail')
  })

  it('keeps provider raw-MIME acquisition failures fail-closed', async () => {
    mockTriageSettings.rspamd_enabled = true
    mockMessage.source_provider = 'google'

    const result = await executeEmailSpamScan({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'msg-1',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(false)
    expect(mockImmediateDispatch).not.toHaveBeenCalled()
    expect(mockStore.markError).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ code: 'SPAM_SCAN_ERROR' }),
      expect.objectContaining({ next_retry_at: expect.anything() })
    )
    expect(mockReleaseSpamLease).toHaveBeenCalledWith(
      mockDb,
      'tenant-1',
      'msg-1',
      'worker-1',
      false,
      expect.objectContaining({ error: expect.objectContaining({ code: 'SPAM_SCAN_ERROR' }) })
    )
    expect(mockStore.markSuccess).not.toHaveBeenCalled()
  })
})
