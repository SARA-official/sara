import { describe, expect, it, vi } from 'vitest'
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {} }))
import { OutboundSendService } from './OutboundSendService'
import { OutboundGateBlockedError } from './outbound/delivery/OutboundHardGate'

function graph(failure?: 'prepare' | 'send' | 'recipient') {
  let snapshot: any = {}
  const calls: Array<{ path: string; method: string; body?: any }> = []
  const client = { api: (path: string) => {
    const request = {
      middlewareOptions: (options: any[]) => { expect(options[0].maxRetries).toBe(0); return request },
      select: () => request,
      get: async () => { calls.push({ path, method: 'GET' }); return path.endsWith('/attachments') ? { value: [{ id: 'copy-1' }, { id: 'copy-2' }] } : failure === 'recipient' ? { ...snapshot, bccRecipients: [{ emailAddress: { address: 'TEST-unapproved@example.invalid' } }] } : snapshot },
      post: async (body: any) => {
        calls.push({ path, method: 'POST', body })
        if (path.endsWith('/send') && failure === 'send') throw Object.assign(new Error('TEST lost send response'), { code: 'ETIMEDOUT' })
        if (path.endsWith('/createForward')) return { id: 'TEST-forward-draft', body: { contentType: 'HTML',
          content: '<p>TEST intro</p><blockquote><p>TEST ORIGINAL</p></blockquote>' } }
        return {}
      },
      patch: async (body: any) => { calls.push({ path, method: 'PATCH', body }); snapshot = body; return {} },
      delete: async () => {
        calls.push({ path, method: 'DELETE' })
        if (path.includes('/attachments/') && failure === 'prepare') throw Object.assign(new Error('TEST attachment removal denied'), { statusCode: 403 })
      },
    }
    return request
  } }
  return { client, calls }
}
const row = { id: 'TEST-send', subject: 'TEST 8.39 forward', to_addrs: [], cc_addrs: [], bcc_addrs: [], body_text: 'TEST intro', body_html: '<p>TEST intro</p>' }
const kept = [{ filename: 'TEST kept.txt', mime: 'text/plain', bytes: Buffer.from('TEST kept bytes') }]

describe('TEST 8.39 Microsoft forward preparation', () => {
  it('keeps one provider quote and sends only the approved retained attachment once', async () => {
    const { client, calls } = graph(); const service = new OutboundSendService() as any
    service.beforeProviderCall = vi.fn().mockResolvedValue(undefined)
    await service.sendMicrosoftForward(client, row, 'TEST-source', { toRecipients: [], ccRecipients: [], bccRecipients: [], attachments: ['not-copied'] }, kept)
    const created = calls.find(call => call.path.endsWith('/createForward'))!
    expect(created.body.message.attachments).toBeUndefined()
    expect(calls.filter(call => call.method === 'DELETE' && call.path.includes('/attachments/'))).toHaveLength(2)
    const added = calls.filter(call => call.method === 'POST' && call.path.endsWith('/attachments'))
    expect(added).toHaveLength(1); expect(added[0]!.body.name).toBe('TEST kept.txt')
    const html = calls.find(call => call.method === 'PATCH')!.body.body.content
    expect(html.match(/TEST ORIGINAL/g)).toHaveLength(1)
    expect(calls.filter(call => call.path.endsWith('/send'))).toHaveLength(1)
    expect(service.beforeProviderCall).toHaveBeenCalledTimes(2)
  })
  it('never sends after preparation failure and cleans up its known unsent draft', async () => {
    const { client, calls } = graph('prepare'); const service = new OutboundSendService() as any
    service.beforeProviderCall = vi.fn().mockResolvedValue(undefined)
    await expect(service.sendMicrosoftForward(client, row, 'TEST-source', { toRecipients: [], ccRecipients: [], bccRecipients: [] }, kept)).rejects.toMatchObject({ code: 'PREFLIGHT_FAILED' })
    expect(calls.some(call => call.path.endsWith('/send'))).toBe(false)
    expect(calls).toContainEqual({ path: '/me/messages/TEST-forward-draft', method: 'DELETE' })
  })
  it('propagates an uncertain final send once, without cleanup or a second send', async () => {
    const { client, calls } = graph('send'); const service = new OutboundSendService() as any
    service.beforeProviderCall = vi.fn().mockResolvedValue(undefined)
    await expect(service.sendMicrosoftForward(client, row, 'TEST-source', { toRecipients: [], ccRecipients: [], bccRecipients: [] }, kept)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    expect(calls.filter(call => call.path.endsWith('/send'))).toHaveLength(1)
    expect(calls.filter(call => call.path === '/me/messages/TEST-forward-draft' && call.method === 'DELETE')).toHaveLength(0)
  })
  it('refuses an unapproved provider-side Bcc recipient before final send', async () => {
    const { client, calls } = graph('recipient'); const service = new OutboundSendService() as any
    service.beforeProviderCall = vi.fn().mockResolvedValue(undefined)
    await expect(service.sendMicrosoftForward(client, row, 'TEST-source', { toRecipients: [], ccRecipients: [], bccRecipients: [] }, kept))
      .rejects.toMatchObject({ code: 'PREFLIGHT_FAILED' })
    expect(calls.some(call => call.path.endsWith('/send'))).toBe(false)
  })

  it('rechecks approval before final send and blocks a stale click', async () => {
    const { client, calls } = graph(); const service = new OutboundSendService() as any
    service.beforeProviderCall = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(
      new OutboundGateBlockedError({ allowed: false, reason_code: 'approval_hash_mismatch', offending: [] }))
    await expect(service.sendMicrosoftForward(client, row, 'TEST-source', { toRecipients: [], ccRecipients: [], bccRecipients: [] }, kept)).rejects.toMatchObject({ code: 'OUTBOUND_BLOCKED' })
    expect(calls.some(call => call.path.endsWith('/send'))).toBe(false)
  })
})
