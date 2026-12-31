import { runWithHumanOutboundControl } from '../delivery/HumanSendApproval'

vi.mock('../../GuestAccessService', () => ({ guestAccessService: { mailLimit: async () => 'all' } }))
vi.mock('../delivery/OutboundSendNotification', () => ({ syncOutboundSendNotification: vi.fn(async () => undefined) }))
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ query: string; values: unknown[] }>,
  row: null as import('../delivery/OutboundDeliveryCommands').OutboundSendRow | null,
  /** When set, the send list read returns these rows instead of `row`. */
  rows: null as import('../delivery/OutboundDeliveryCommands').OutboundSendRow[] | null,
  stateCounts: [] as Array<{ state: string; total: string }>,
  cancelled: true,
  reopened: true,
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
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const fragment = {
        strings,
        values,
        execute: async () => {
          const flat: string[] = []
          const flatValues: unknown[] = []
          // Nested fragments (including `sql.join`) flatten recursively into `?` placeholders.
          const walk = (parts: ArrayLike<string>, args: unknown[]) => {
            Array.from(parts).forEach((part, index) => {
              flat.push(part)
              if (index < args.length) {
                const value = args[index] as { strings?: TemplateStringsArray; values?: unknown[] }
                if (value && typeof value === 'object' && value.strings) {
                  walk(value.strings, value.values ?? [])
                } else {
                  flat.push('?')
                  flatValues.push(value)
                }
              }
            })
          }
          walk(strings, values)
          const query = flat.join('').replace(/\s+/g, ' ').trim()
          fixture.calls.push({ query, values: flatValues })
          if (query.startsWith('SELECT s.*'))
            return { rows: fixture.rows ?? (fixture.row ? [fixture.row] : []) }
          if (query.startsWith('SELECT s.send_status::text AS state'))
            return { rows: fixture.stateCounts }
          if (query.includes("SET send_status = 'cancelled'")) {
            return {
              rows: fixture.cancelled ? [{ id: 'send', draft_id: 'draft', draft_version: 3 }] : [],
            }
          }
          if (query.startsWith('UPDATE public.outbound_draft')) {
            return { rows: fixture.reopened ? [{ id: 'draft', version: 5 }] : [] }
          }
          return { rows: [] }
        },
      }
      return fragment
    },
    {
      // Flattens to `?, ?, …` with the joined fragments' values, like Kysely's `sql.join`.
      join: (items: unknown[]) => ({
        strings: ['', ...items.slice(1).map(() => ', '), ''],
        values: items,
      }),
    }
  ),
}))
vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../schema/outboundDeliverySchema', () => ({
  getOutboundDeliverySchema: async () => fixture.schema,
  outboundSchemaBinding: (schema: { ready: boolean }) =>
    schema.ready
      ? { schema: 'ready', pending_migration: null }
      : { schema: 'pending', pending_migration: 'M2' },
}))

import {
  OutboundDeliveryCommands,
  presentOutboundSend,
  type OutboundSendRow,
} from '../delivery/OutboundDeliveryCommands'

const actor = { tenantId: 'tenant', userId: 'user' }
const ready = {
  cancelledStatus: true,
  cancelledAt: true,
  reconciliationEvidence: true,
  draftVersionOnce: true,
  ready: true,
  missing: [],
}
const pending = {
  cancelledStatus: false,
  cancelledAt: false,
  reconciliationEvidence: false,
  draftVersionOnce: false,
  ready: false,
  missing: ['enum:outbound_send_status_enum.cancelled'],
}

function row(overrides: Partial<OutboundSendRow> = {}): OutboundSendRow {
  return {
    id: 'send',
    draft_id: 'draft',
    draft_version: 3,
    send_status: 'queued',
    provider: 'google',
    from_addr: { email: 'me@example.com' },
    to_addrs: [{ email: 'to@example.com', name: 'To' }],
    cc_addrs: [],
    bcc_addrs: [{ email: 'hidden@example.com' }],
    subject: 'Hello',
    attachments: [{ asset_id: 'asset', version: 2, filename: 'a.pdf' }],
    created_at: '2026-09-19T10:00:00Z',
    updated_at: '2026-09-19T10:00:00Z',
    sent_at: null,
    cancelled_at: null,
    retry_count: 0,
    next_retry_at: null,
    retry_eligible: false,
    provider_reference: null,
    last_error: null,
    reconciliation_evidence: null,
    draft_state: 'queued',
    draft_current_version: 4,
    late_reference: null,
    late_completed_at: null,
    late_seen: false,
    ...overrides,
  }
}

function commands() {
  const sends = { reconcileUnknown: vi.fn().mockResolvedValue({ id: 'send', status: 'sent' }) }
  const db = { transaction: () => ({ execute: (work: (tx: object) => unknown) => work({}) }) }
  const service = new OutboundDeliveryCommands(db as never, sends as never)
  // Existing command fixtures represent verified human routes; direct-call denial is separate.
  for (const [method, action] of [['cancel', 'cancel'], ['retry', 'retry'], ['reconcile', 'reconcile'], ['reopenDraft', 'reopen']] as const) {
    const perform = (service as any)[method].bind(service)
    Object.defineProperty(service, method, { value: (actor: any, sendId: string, ...rest: unknown[]) =>
      runWithHumanOutboundControl({ ...actor, sendId, action }, () => perform(actor, sendId, ...rest)) })
  }
  return { service, sends }
}

describe('outbound send status read', () => {
  it('offers cancel for an unclaimed send only once M2 exists', () => {
    expect(presentOutboundSend(row(), ready).commands.cancel).toEqual({
      available: true,
      reason_code: null,
    })
    const early = presentOutboundSend(row(), pending)
    expect(early.commands.cancel).toEqual({ available: false, reason_code: 'schema_pending' })
    expect(early.binding).toEqual({ schema: 'pending', pending_migration: 'M2' })
    expect(presentOutboundSend(row({ send_status: 'sending' }), ready).commands.cancel).toEqual({
      available: false,
      reason_code: 'not_cancellable',
    })
    expect(
      presentOutboundSend(row({ send_status: 'failed', retry_eligible: true }), ready).commands
        .cancel.available
    ).toBe(true)
  })

  it('never presents an uncertain delivery as sent and marks its retry as a duplicate risk', () => {
    const unknown = presentOutboundSend(
      row({
        send_status: 'delivery_unknown',
        retry_count: 1,
        last_error: { code: 'PROVIDER_SERVER_ERROR', message: 'x', http_status: 503 },
        late_seen: true,
        late_reference: 'gmail-late',
      }),
      ready
    )
    expect(unknown.state).toBe('delivery_unknown')
    expect(unknown.sent_at).toBeNull()
    expect(unknown.late_acceptance).toEqual({
      provider_reference: 'gmail-late',
      completed_at: null,
    })
    expect(unknown.commands.reconcile.available).toBe(true)
    expect(unknown.commands.retry).toEqual({
      available: true,
      reason_code: null,
      duplicate_risk: true,
    })
    expect(unknown.commands.reopen).toEqual({ available: false, reason_code: 'not_reopenable' })
    expect(
      presentOutboundSend(row({ send_status: 'delivery_unknown' }), pending).commands.reconcile
    ).toEqual({ available: false, reason_code: 'schema_pending' })
  })

  it('offers a human retry only for failures the same message can survive', () => {
    const reauth = presentOutboundSend(
      row({
        send_status: 'failed',
        retry_count: 1,
        last_error: { code: 'SENDER_REAUTH_REQUIRED', retryable: false },
      }),
      pending
    )
    // Re-queuing a failed send needs no new column: available before M2.
    expect(reauth.commands.retry).toEqual({
      available: true,
      reason_code: null,
      duplicate_risk: false,
    })
    const recipient = presentOutboundSend(
      row({
        send_status: 'failed',
        retry_count: 1,
        last_error: { code: 'PROVIDER_INVALID_RECIPIENT', retryable: false },
      }),
      ready
    )
    expect(recipient.commands.retry.reason_code).toBe('not_retryable')
    expect(recipient.commands.reopen).toEqual({ available: true, reason_code: null })
    const exhausted = presentOutboundSend(
      row({ send_status: 'failed', retry_count: 10, last_error: { retryable: true } }),
      ready
    )
    expect(exhausted.commands.retry.reason_code).toBe('retry_limit_reached')
    const reopened = presentOutboundSend(
      row({
        send_status: 'failed',
        retry_count: 1,
        last_error: { code: 'SENDER_REAUTH_REQUIRED' },
        draft_state: 'draft',
        draft_current_version: 5,
      }),
      ready
    )
    expect(reopened.commands.retry.reason_code).toBe('draft_changed')
    expect(reopened.commands.reopen.reason_code).toBe('draft_changed')
  })

  it('presents recipients, sender and attachments of the frozen message', () => {
    const read = presentOutboundSend(row(), ready)
    expect(read.sender).toEqual({ email: 'me@example.com', name: null })
    expect(read.recipients.to).toEqual([{ email: 'to@example.com', name: 'To' }])
    expect(read.recipients.bcc).toEqual([{ email: 'hidden@example.com', name: null }])
    expect(read.attachments).toEqual([{ asset_id: 'asset', version: 2, filename: 'a.pdf' }])
  })
})

describe('outbound send commands', () => {
  beforeEach(() => {
    fixture.calls.length = 0
    fixture.row = row()
    fixture.cancelled = true
    fixture.reopened = true
    fixture.schema = { ...ready }
  })

  it('answers cancel honestly before M2 and writes nothing', async () => {
    fixture.schema = { ...pending }
    const { service } = commands()
    await expect(service.cancel(actor, 'send')).rejects.toMatchObject({
      code: 'CANCEL_NOT_AVAILABLE',
      statusCode: 409,
      details: { reason_code: 'schema_pending' },
    })
    expect(fixture.calls).toHaveLength(0)
  })

  it('cancels only an unclaimed send, atomically, and hands the draft back', async () => {
    const { service } = commands()
    fixture.row = row({ send_status: 'cancelled' })
    const read = await service.cancel(actor, 'send')
    const update = fixture.calls.find((call) =>
      call.query.includes("SET send_status = 'cancelled'")
    )
    expect(update?.query).toContain(
      "(send_status = 'queued' OR (send_status = 'failed' AND retry_eligible = true))"
    )
    expect(update?.values).toEqual(['send', 'tenant', 'user'])
    const draft = fixture.calls.find((call) =>
      call.query.startsWith('UPDATE public.outbound_draft')
    )
    expect(draft?.query).toContain("state = 'queued'")
    expect(draft?.values).toContain(4)
    expect(read.state).toBe('cancelled')
  })

  it('reports a send already claimed by a worker as not cancellable', async () => {
    fixture.cancelled = false
    fixture.row = row({ send_status: 'sending' })
    const { service } = commands()
    await expect(service.cancel(actor, 'send')).rejects.toMatchObject({
      code: 'SEND_NOT_CANCELLABLE',
      details: { state: 'sending' },
    })
    expect(
      fixture.calls.some((call) => call.query.startsWith('UPDATE public.outbound_draft'))
    ).toBe(false)
  })

  it('treats a repeated cancel as done', async () => {
    fixture.cancelled = false
    fixture.row = row({ send_status: 'cancelled' })
    const { service } = commands()
    await expect(service.cancel(actor, 'send')).resolves.toMatchObject({ state: 'cancelled' })
  })

  it('requires an explicit duplicate-risk acknowledgement to retry an uncertain delivery', async () => {
    fixture.row = row({ send_status: 'delivery_unknown', retry_count: 1 })
    const { service } = commands()
    await expect(service.retry(actor, 'send', {})).rejects.toMatchObject({
      code: 'DUPLICATE_RISK_NOT_ACKNOWLEDGED',
      statusCode: 422,
    })
    expect(fixture.calls.some((call) => call.query.startsWith('UPDATE'))).toBe(false)
    await service.retry(actor, 'send', { acknowledge_duplicate_risk: true })
    const update = fixture.calls.find((call) =>
      call.query.startsWith('UPDATE public.outbound_send')
    )
    expect(update?.query).toContain("send_status = 'queued'")
    expect(update?.query).toContain("send_status = 'delivery_unknown'")
    const evidence = update?.values.find((value) => String(value).includes('retry_requested'))
    expect(JSON.parse(String(evidence))).toMatchObject({
      resolution: 'retry_requested',
      acknowledged_duplicate_risk: true,
      resolved_by: 'user',
    })
  })

  it('refuses a retry that the status read does not offer', async () => {
    fixture.row = row({ send_status: 'sent' })
    const { service } = commands()
    await expect(service.retry(actor, 'send', {})).rejects.toMatchObject({
      code: 'SEND_NOT_RETRYABLE',
      details: { reason_code: 'not_retryable' },
    })
  })

  it('reopens the draft of a terminally failed send at a new version', async () => {
    fixture.row = row({
      send_status: 'failed',
      retry_count: 1,
      last_error: { code: 'PROVIDER_INVALID_RECIPIENT', retryable: false },
    })
    const { service } = commands()
    const result = await service.reopenDraft(actor, 'send')
    expect(result.draft_id).toBe('draft')
    expect(result.draft_version).toBe(5)
    fixture.schema = { ...pending }
    await expect(service.reopenDraft(actor, 'send')).rejects.toMatchObject({
      code: 'REOPEN_NOT_AVAILABLE',
      details: { reason_code: 'schema_pending' },
    })
  })

  it('delegates reconciliation to the canonical send service with the actor as owner', async () => {
    fixture.row = row({ send_status: 'sent' })
    const { service, sends } = commands()
    const evidence = {
      source: 'provider_sent_item' as const,
      reference: 'gmail-1',
      detail: 'Found in Sent',
      observed_at: '2026-09-19T10:00:00Z',
    }
    await service.reconcile(actor, 'send', { resolution: 'sent', evidence })
    expect(sends.reconcileUnknown).toHaveBeenCalledWith({
      tenant_id: 'tenant',
      user_id: 'user',
      actor_id: 'user',
      send_id: 'send',
      resolution: 'sent',
      evidence,
    })
  })

  it('answers 404 for a send of another user', async () => {
    fixture.row = null
    const { service } = commands()
    await expect(service.status(actor, 'send')).rejects.toMatchObject({
      code: 'SEND_NOT_FOUND',
      statusCode: 404,
    })
    const read = fixture.calls[0]
    expect(read?.query).toContain('s.tenant_id = ?::uuid AND s.user_id = ?::uuid')
    expect(read?.values.slice(0, 2)).toEqual(['tenant', 'user'])
  })
})

describe('outbound sends of one contact', () => {
  beforeEach(() => {
    fixture.calls = []
    fixture.rows = null
    fixture.stateCounts = []
    fixture.schema = { ...ready }
  })

  function listing() {
    const trx = {}
    const db = {
      transaction: () => ({
        setIsolationLevel: () => ({
          setAccessMode: () => ({ execute: (work: (tx: object) => unknown) => work(trx) }),
        }),
      }),
    }
    return new OutboundDeliveryCommands(db as never, {} as never)
  }

  it('filters by state, pages with an offset and reports exact totals per state', async () => {
    fixture.rows = [row({ id: 'a', send_status: 'failed' }), row({ id: 'b' }), row({ id: 'c' })]
    fixture.stateCounts = [
      { state: 'queued', total: '4' },
      { state: 'failed', total: '1' },
      { state: 'sent', total: '9' },
      { state: 'blocked', total: '2' },
    ]
    const page = await listing().listForContact(actor, 'contact', 2, {
      states: ['queued', 'failed', 'blocked'],
      offset: 20,
    })
    expect(page.items.map((item) => item.id)).toEqual(['a', 'b'])
    expect(page.total).toBe(7)
    expect(page.counts).toEqual({
      queued: 4,
      sending: 0,
      sent: 9,
      failed: 1,
      delivery_unknown: 0,
      blocked: 2,
      cancelled: 0,
    })
    expect(page.next_cursor).toBe('22')
    const read = fixture.calls.find((call) => call.query.startsWith('SELECT s.*'))
    expect(read?.query).toContain('AND d.contact_id = ?::uuid')
    expect(read?.query).toContain('AND s.send_status::text IN (?, ?, ?)')
    expect(read?.query).toContain('OFFSET ?')
    expect(read?.values).toEqual(['tenant', 'user', 'contact', 'queued', 'failed', 'blocked', 3, 20])
  })

  it('counts every state when no filter is given and stops paging at the end', async () => {
    fixture.rows = [row({ id: 'a' })]
    fixture.stateCounts = [
      { state: 'sent', total: '2' },
      { state: 'delivery_unknown', total: '1' },
    ]
    const page = await listing().listForContact(actor, 'contact', 20)
    expect(page.total).toBe(3)
    expect(page.next_cursor).toBeNull()
    const read = fixture.calls.find((call) => call.query.startsWith('SELECT s.*'))
    expect(read?.query).not.toContain('send_status::text IN')
    expect(read?.query).not.toContain('OFFSET')
  })
})

 it('refuses direct automatic cancel/retry before any database access', async () => {
  const raw = new OutboundDeliveryCommands({} as never, {} as never)
  await expect(raw.cancel(actor, 'send')).rejects.toMatchObject({ code: 'OUTBOUND_HUMAN_COMMAND_REQUIRED' })
  await expect(raw.retry(actor, 'send', {})).rejects.toMatchObject({ code: 'OUTBOUND_HUMAN_COMMAND_REQUIRED' })
})
