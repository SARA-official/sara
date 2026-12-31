import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getActiveAccount: vi.fn(),
  getValidAccessToken: vi.fn(),
  selectFrom: vi.fn(),
  storageFrom: vi.fn(),
  storageDownload: vi.fn(),
}))

vi.mock('../../../config/database', () => ({
  getDatabase: () => ({ selectFrom: mocks.selectFrom }),
}))
vi.mock('../../../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    storage: { from: mocks.storageFrom },
  }),
}))
vi.mock('../../IntegrationAccountService', () => ({
  integrationAccountService: {
    getActiveAccount: mocks.getActiveAccount,
    getValidAccessToken: mocks.getValidAccessToken,
  },
}))
// These existing preflight cases have a readable, permissive setting; gate refusals are
// exercised separately against the real dispatcher/provider-call sites.
vi.mock('../delivery/OutboundHardGateSettingService', () => ({
  evaluateOutboundGateForSender: vi.fn(async () => ({ allowed: true })),
}))

import {
  DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES,
  OutboundSendService,
  outboundAttemptKey,
  resolveOutboundRetryPolicy,
} from '../../OutboundSendService'

const input = {
  tenant_id: 'tenant',
  user_id: 'user',
  source_account_id: 'account',
  request_id: 'request',
  provider: 'google' as const,
  from_addr: { email: 'sender@example.com' },
  to_addrs: [{ email: 'recipient@example.com' }],
  subject: 'Subject',
}

describe('outbound delivery preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getActiveAccount.mockResolvedValue({
      id: 'account',
      account_email: 'sender@example.com',
      enabled_products: { mail: true },
    })
    mocks.getValidAccessToken.mockResolvedValue('token')
    mocks.storageFrom.mockReturnValue({ download: mocks.storageDownload })
  })

  it('rejects a disconnected transport and malformed recipients before dispatch', async () => {
    const service = new OutboundSendService()
    await expect((service as any).deliverOutbound({ ...input, provider: 'smtp' })).rejects.toThrow(
      'SMTP transport is not configured'
    )
    await expect(
      (service as any).deliverOutbound({ ...input, to_addrs: [{ email: 'not-an-email' }] })
    ).rejects.toThrow('Valid address email')
    await expect((service as any).deliverOutbound({ ...input, to_addrs: [] })).rejects.toThrow(
      'At least one recipient'
    )
    expect(mocks.getValidAccessToken).not.toHaveBeenCalled()
  })

  it('rechecks connected sender, mail capability, and credential before provider contact', async () => {
    const service = new OutboundSendService()
    await expect(
      (service as any).deliverOutbound({ ...input, from_addr: { email: 'other@example.com' } })
    ).rejects.toThrow('Sender does not match')
    mocks.getActiveAccount.mockResolvedValueOnce({
      account_email: input.from_addr.email,
      enabled_products: { mail: false },
    })
    await expect((service as any).deliverOutbound(input)).rejects.toThrow('Mail is not enabled')
    mocks.getValidAccessToken.mockRejectedValueOnce(new Error('Reconnect integration'))
    await expect((service as any).deliverOutbound(input)).rejects.toThrow('Reconnect integration')
    expect(mocks.getActiveAccount).toHaveBeenCalledWith('tenant', 'user', 'google', 'account')
  })

  it('does not silently omit an unavailable attachment', async () => {
    const service = new OutboundSendService()
    const select = {
      select: () => select,
      where: () => select,
      executeTakeFirst: async () => undefined,
    }
    mocks.selectFrom.mockReturnValue(select)
    await expect(
      (service as any).resolveAttachmentPayloads([{ asset_id: 'missing' }], 'tenant', 'user')
    ).rejects.toThrow('Attachment is unavailable')
  })

  it('fails closed before storage when a draft attachment became internal-only', async () => {
    const whereCalls: unknown[][] = []
    const query = {
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    query.select.mockReturnValue(query)
    query.where.mockImplementation((...args: unknown[]) => {
      whereCalls.push(args)
      return query
    })
    mocks.selectFrom.mockReturnValue(query)
    const service = new OutboundSendService()

    await expect(
      (service as any).resolveAttachmentPayloads(
        [{ asset_id: 'draft-attachment', version: 1 }],
        'tenant',
        'user'
      )
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_UNAVAILABLE',
      message: 'Attachment is unavailable',
    })

    const fence = whereCalls.find((args) => args.length === 1)?.[0] as {
      toOperationNode: () => unknown
    }
    expect(JSON.stringify(fence.toOperationNode())).toContain(
      'sara.asset.internal-tool-broker-result.v1'
    )
    expect(mocks.storageFrom).not.toHaveBeenCalled()
    expect(mocks.storageDownload).not.toHaveBeenCalled()
  })

  it('derives one attempt key from caller intent, independent of worker bookkeeping', () => {
    const intent = { ...input, attachments: [] }
    const first = outboundAttemptKey(intent)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    const withBookkeeping = { ...intent, lease_owner: 'worker-a', id: 'send-a' }
    expect(outboundAttemptKey(withBookkeeping)).toBe(first)
    expect(outboundAttemptKey({ ...intent, user_id: 'other-actor' })).not.toBe(first)
    expect(outboundAttemptKey({ ...intent, body_text: 'changed' })).not.toBe(first)
    expect(() => outboundAttemptKey({ ...input, request_id: null })).toThrow(
      'Caller request ID is required'
    )
  })

  it('uses the owner approved retry schedule and allows bounded configuration', () => {
    expect(resolveOutboundRetryPolicy()).toEqual({
      maxAttempts: 3,
      delaysMinutes: [...DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES],
    })
    expect(resolveOutboundRetryPolicy({ maxAttempts: 2, retryDelaysMinutes: [1, 7] })).toEqual({
      maxAttempts: 2,
      delaysMinutes: [1, 7],
    })
    expect(resolveOutboundRetryPolicy({ maxAttempts: 4, retryDelaysMinutes: [2] })).toEqual({
      maxAttempts: 4,
      delaysMinutes: [2, 2, 2, 2],
    })
    expect(resolveOutboundRetryPolicy({ maxAttempts: 0 })).toEqual({
      maxAttempts: 3,
      delaysMinutes: [...DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES],
    })
  })
})
