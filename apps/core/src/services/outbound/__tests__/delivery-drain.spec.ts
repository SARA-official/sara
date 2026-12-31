vi.mock('../delivery/OutboundSendNotification', () => ({ syncOutboundSendNotification: vi.fn(async () => undefined) }))
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ query: string; values: unknown[] }>,
  candidates: [] as Record<string, unknown>[],
  completed: true,
  failed: true,
  expired: [] as Array<{ id: string; retry_count: number }>,
  reconciled: true,
  schema: {
    cancelledStatus: true,
    cancelledAt: true,
    reconciliationEvidence: true,
    draftVersionOnce: true,
    ready: true,
    missing: [] as string[],
  },
}))

vi.mock('kysely', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    execute: async () => {
      const query = strings.join('?').replace(/\s+/g, ' ').trim()
      fixture.calls.push({ query, values })
      if (query.startsWith('SELECT * FROM public.outbound_send')) {
        return { rows: fixture.candidates.splice(0, 1) }
      }
      if (query.startsWith('UPDATE public.outbound_send')) {
        if (query.includes("WHERE send_status = 'sending'")) return { rows: fixture.expired }
        if (query.includes("SET send_status = 'sending'")) {
          const row = fixture.candidates[0] || currentRow
          return {
            rows: [{ ...row, retry_count: 1, attempt_id: values[1], lease_owner: values[0] }],
          }
        }
        if (query.includes("SET send_status = 'sent'")) {
          return { rows: fixture.completed ? [{ id: 'send' }] : [] }
        }
        if (query.includes('reconciliation_evidence =')) {
          return { rows: fixture.reconciled ? [{ id: 'send', retry_count: 1 }] : [] }
        }
        if (query.includes('next_retry_at = CASE WHEN')) {
          return { rows: fixture.failed ? [{ id: 'send' }] : [] }
        }
      }
      return { rows: [] }
    },
  }),
}))
vi.mock('../../../config/database', () => ({
  getDatabase: () => ({
    transaction: () => ({ execute: async (work: (tx: object) => unknown) => work({}) }),
  }),
}))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../schema/outboundDeliverySchema', () => ({
  getOutboundDeliverySchema: async () => fixture.schema,
}))

import {
  DeliveryUnknownError,
  OUTBOUND_MAX_TOTAL_ATTEMPTS,
  OutboundSendService,
} from '../../OutboundSendService'
import { classifyProviderError, ProviderDispatchError } from '../delivery/providerErrors'

const currentRow = {
  id: 'send',
  tenant_id: 'tenant',
  user_id: 'user',
  request_id: 'request',
  retry_count: 0,
  provider: 'google',
  source_account_id: 'account',
  from_addr: { email: 'sender@example.com' },
  to_addrs: [{ email: 'to@example.com' }],
  cc_addrs: [],
  bcc_addrs: [],
  subject: 'Subject',
  body_text: 'Body',
  body_html: null,
  attachments: [],
}

describe('outbound drain recovery', () => {
  beforeEach(() => {
    fixture.calls.length = 0
    fixture.candidates = [{ ...currentRow }]
    fixture.completed = true
    fixture.failed = true
    fixture.expired = []
    fixture.reconciled = true
    fixture.schema = {
      cancelledStatus: true,
      cancelledAt: true,
      reconciliationEvidence: true,
      draftVersionOnce: true,
      ready: true,
      missing: [],
    }
  })

  it('claims a queued send once with a durable intent key and absolute lease', async () => {
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound').mockResolvedValue({
      provider_reference: 'gmail-id',
      provider_result: { accepted: true, provider: 'google' },
    })
    expect(await service.processQueued({ limit: 1 })).toEqual({ processed: 1, failed: 0 })
    expect(await service.processQueued({ limit: 1 })).toEqual({ processed: 0, failed: 0 })
    expect(deliver).toHaveBeenCalledOnce()
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(/FOR UPDATE SKIP LOCKED/)
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(
      /lease_until = now\(\) \+ interval '2 minutes'/
    )
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(
      /INSERT INTO public.outbound_send_attempt/
    )
  })

  it('moves an expired lease to unknown and never selects it for resend', async () => {
    fixture.candidates = []
    fixture.expired = [{ id: 'send', retry_count: 1 }]
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound')
    expect(await service.processQueued({ limit: 1 })).toEqual({ processed: 0, failed: 0 })
    expect(deliver).not.toHaveBeenCalled()
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(
      /send_status = 'delivery_unknown'.*lease_until <= now\(\)/
    )
  })

  it('parks a provider timeout without retry eligibility', async () => {
    const service = new OutboundSendService()
    vi.spyOn(service as any, 'deliverOutbound').mockRejectedValue(
      new DeliveryUnknownError(new Error('timeout'))
    )
    expect(await service.processQueued({ limit: 1, maxAttempts: 3 })).toEqual({
      processed: 0,
      failed: 1,
    })
    const failure = fixture.calls.find((call) => call.query.includes('next_retry_at = ?'))
    expect(failure?.query).toContain('retry_eligible = ?')
    expect(failure?.values).toContain(false)
    expect(failure?.values).toContain('delivery_unknown')
  })

  it('cannot mark a stale claim sent after its lease has expired', async () => {
    fixture.completed = false
    const service = new OutboundSendService()
    vi.spyOn(service as any, 'deliverOutbound').mockResolvedValue({
      provider_reference: 'gmail-id',
      provider_result: { accepted: true, provider: 'google' },
    })
    expect(await service.processQueued({ limit: 1 })).toEqual({ processed: 0, failed: 1 })
    expect(fixture.calls.some((call) => call.values.includes('accepted_late'))).toBe(true)
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(/lease_until <= now\(\)/)
  })

  it('requires scoped human evidence to resolve unknown delivery', async () => {
    const service = new OutboundSendService()
    const base = {
      tenant_id: 'tenant',
      user_id: 'user',
      actor_id: 'user',
      send_id: 'send',
      resolution: 'sent' as const,
      evidence: {
        source: 'provider_sent_item' as const,
        reference: 'gmail-id',
        detail: 'Seen in provider sent items',
        observed_at: '2026-09-18T02:00:00Z',
      },
    }
    await expect(
      service.reconcileUnknown({ ...base, evidence: { ...base.evidence, reference: '' } })
    ).rejects.toThrow('requires a reference')
    await expect(service.reconcileUnknown({ ...base, actor_id: 'other' })).rejects.toThrow(
      'must own the send'
    )
    expect(await service.reconcileUnknown(base)).toEqual({ id: 'send', status: 'sent' })
    expect(fixture.calls.map((call) => call.query).join('\n')).toMatch(
      /send_status = 'delivery_unknown'/
    )
  })

  it('refuses reconciliation before migration M2 without writing the missing column', async () => {
    fixture.schema = {
      cancelledStatus: false,
      cancelledAt: false,
      reconciliationEvidence: false,
      draftVersionOnce: false,
      ready: false,
      missing: ['column:outbound_send.reconciliation_evidence'],
    }
    const service = new OutboundSendService()
    await expect(
      service.reconcileUnknown({
        tenant_id: 'tenant',
        user_id: 'user',
        actor_id: 'user',
        send_id: 'send',
        resolution: 'not_sent',
        evidence: {
          source: 'human_investigation',
          reference: 'ticket-1',
          detail: 'Not in the sent folder',
          observed_at: '2026-09-19T02:00:00Z',
        },
      })
    ).rejects.toMatchObject({
      code: 'RECONCILIATION_NOT_AVAILABLE',
      statusCode: 409,
      details: { reason_code: 'schema_pending' },
    })
    expect(fixture.calls.some((call) => call.query.includes('reconciliation_evidence'))).toBe(false)
  })

  it('records a human not-sent decision as a terminal failure a human may re-queue', async () => {
    const service = new OutboundSendService()
    expect(
      await service.reconcileUnknown({
        tenant_id: 'tenant',
        user_id: 'user',
        actor_id: 'user',
        send_id: 'send',
        resolution: 'not_sent',
        evidence: {
          source: 'provider_rejection',
          reference: 'bounce-1',
          detail: 'Provider rejected the attempt',
          observed_at: '2026-09-19T02:00:00Z',
        },
      })
    ).toEqual({ id: 'send', status: 'failed' })
    const update = fixture.calls.find((call) => call.query.includes('reconciliation_evidence ='))
    expect(update?.values).toContain('failed')
    expect(update?.values.some((value) => String(value).includes('RECONCILED_NOT_SENT'))).toBe(true)
  })

  it('stores a classified provider rejection and stops the sender pass on a rate limit', async () => {
    fixture.candidates = [{ ...currentRow }, { ...currentRow, id: 'send-2' }]
    fixture.failed = true
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound').mockRejectedValue(
      new ProviderDispatchError(
        classifyProviderError(
          'microsoft',
          Object.assign(new Error('throttled'), {
            statusCode: 429,
            code: 'ApplicationThrottled',
            headers: new Headers({ 'retry-after': '120' }),
          })
        )
      )
    )
    expect(await service.processQueued({ tenant_id: 'tenant', user_id: 'user', limit: 5 })).toEqual(
      { processed: 0, failed: 1, stopped_reason: 'rate_limited' }
    )
    expect(deliver).toHaveBeenCalledOnce()
    const failure = fixture.calls.find((call) => call.query.includes('next_retry_at = ?'))
    expect(failure?.values).toContain('failed')
    expect(failure?.values).toContain(true)
    expect(
      failure?.values.some((value) => String(value).includes('"code":"PROVIDER_RATE_LIMITED"'))
    ).toBe(true)
  })

  it('claims a queued send only below the hard attempt ceiling', async () => {
    const service = new OutboundSendService()
    vi.spyOn(service as any, 'deliverOutbound').mockResolvedValue({
      provider_reference: 'gmail-id',
      provider_result: { accepted: true, provider: 'google' },
    })
    await service.processQueued({ limit: 1 })
    const select = fixture.calls.find((call) =>
      call.query.startsWith('SELECT * FROM public.outbound_send')
    )
    expect(select?.query).toMatch(/send_status = 'queued' AND retry_count < \?/)
    expect(select?.values[0]).toBe(OUTBOUND_MAX_TOTAL_ATTEMPTS)
  })
})
