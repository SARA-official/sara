import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ query: string; values: unknown[] }>,
  tablesReady: true,
  person: [{ deleted_at: null }] as Array<{ deleted_at: Date | null }>,
  senders: [] as Array<Record<string, unknown>>,
  draft: [] as Array<Record<string, unknown>>,
  assets: [] as Array<Record<string, unknown>>,
  candidates: [] as Array<Record<string, unknown>>,
  total: '0',
  schema: {
    cancelledStatus: false,
    cancelledAt: false,
    reconciliationEvidence: false,
    draftVersionOnce: false,
    ready: false,
    missing: ['x'],
  },
}))

vi.mock('kysely', () => {
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({
      strings,
      values,
      execute: async () => {
        const query = strings.join('?').replace(/\s+/g, ' ').trim()
        fixture.calls.push({ query, values })
        if (query.includes('to_regclass')) return { rows: [{ ready: fixture.tablesReady }] }
        if (query.includes('FROM public.contact')) return { rows: fixture.person }
        if (query.includes('FROM public.integration_account')) return { rows: fixture.senders }
        if (query.includes('FROM public.outbound_draft')) return { rows: fixture.draft }
        if (query.startsWith('SELECT a.status::text')) return { rows: fixture.assets.splice(0, 1) }
        if (query.startsWith('SELECT a.id AS asset_id')) return { rows: fixture.candidates }
        if (query.startsWith('SELECT count(*)')) return { rows: [{ total: fixture.total }] }
        return { rows: [] }
      },
    }),
    {
      ref: (value: string) => ({ ref: value }),
      join: (values: readonly unknown[]) => ({ values }),
    }
  )
  return { sql }
})
vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../heartbeat/healthStore', () => ({ createHeartbeatHealthStore: vi.fn() }))
vi.mock('../../DatabaseTenantContext', () => ({ runWithDatabaseTenantContext: vi.fn() }))
vi.mock('../schema/outboundDeliverySchema', () => ({
  getOutboundDeliverySchema: async () => fixture.schema,
  outboundSchemaBinding: (schema: { ready: boolean }) =>
    schema.ready
      ? { schema: 'ready', pending_migration: null }
      : { schema: 'pending', pending_migration: 'M2' },
}))

import {
  attachmentState,
  attachmentDisplayTitle,
  OUTBOUND_DRAIN_FRESHNESS_MS,
  OutboundCapabilityService,
  senderState,
} from '../capabilities/OutboundCapabilityService'

const NOW = Date.parse('2026-09-19T12:00:00Z')
const actor = { tenantId: 'tenant', userId: 'user' }
const readySender = {
  id: 'account-1',
  provider: 'google',
  account_email: 'Me@Example.com',
  account_label: 'Work',
  status: 'active',
  enabled_products: { mail: true },
  capabilities: {},
}

function carriesInternalBackingFence(value: unknown): boolean {
  return JSON.stringify(value).includes('sara.asset.internal-tool-broker-result.v1')
}

function service(tick: unknown = null) {
  return new OutboundCapabilityService({} as never, async () => tick as never)
}

describe('sender and attachment states', () => {
  it('accepts a sender exactly when the draft send check would', () => {
    expect(senderState(readySender)).toBe('ready')
    expect(senderState({ ...readySender, provider: 'microsoft' })).toBe('ready')
    expect(senderState({ ...readySender, provider: 'imap', capabilities: { mail: { send: true } } }))
      .toBe('send_not_permitted')
    expect(senderState({ ...readySender, status: 'revoked' })).toBe('reauth_required')
    expect(senderState({ ...readySender, status: 'error' })).toBe('reauth_required')
    expect(senderState({ ...readySender, status: 'paused' })).toBe('paused')
    expect(senderState({ ...readySender, account_email: null })).toBe('no_address')
    expect(senderState({ ...readySender, enabled_products: { mail: false } })).toBe('mail_disabled')
    expect(senderState({ ...readySender, capabilities: { mail: { send: false } } })).toBe(
      'send_not_permitted'
    )
  })

  it('distinguishes a processing upload from an unusable file', () => {
    expect(attachmentState('ready', 'ready')).toBe('ready')
    expect(attachmentState('processing', 'ready')).toBe('processing')
    expect(attachmentState('ready', 'uploading')).toBe('processing')
    expect(attachmentState('failed', 'ready')).toBe('unavailable')
    expect(attachmentState('ready', null)).toBe('unavailable')
  })
})

describe('outbound capability read', () => {
  beforeEach(() => {
    fixture.calls.length = 0
    fixture.tablesReady = true
    fixture.person = [{ deleted_at: null }]
    fixture.senders = [readySender]
    fixture.draft = []
    fixture.assets = []
    fixture.candidates = []
    fixture.total = '0'
  })

  it('lets a user with a ready sender compose and send to an active contact', async () => {
    const read = await service().read(actor, { contactId: 'contact' }, NOW)
    expect(read).toMatchObject({
      can_compose: true,
      compose_reason_code: null,
      can_send: true,
      send_reason_code: null,
      senders: [
        {
          account_id: 'account-1',
          provider: 'google',
          address: { email: 'me@example.com' },
          label: 'Work',
          state: 'ready',
        },
      ],
      commands: {
        cancel: { available: false, reason_code: 'schema_pending' },
        reconcile: { available: false, reason_code: 'schema_pending' },
      },
      binding: { schema: 'pending', pending_migration: 'M2' },
    })
    const person = fixture.calls.find((call) => call.query.includes('FROM public.contact'))
    expect(person?.values).toEqual(['contact', 'tenant'])
  })

  it('never claims composing is possible without Core evidence', async () => {
    fixture.person = [{ deleted_at: new Date() }]
    expect(await service().read(actor, { contactId: 'contact' }, NOW)).toMatchObject({
      can_compose: false,
      compose_reason_code: 'contact_in_trash',
      can_send: false,
      send_reason_code: 'contact_in_trash',
    })
    fixture.person = []
    expect((await service().read(actor, { contactId: 'contact' }, NOW)).compose_reason_code).toBe(
      'contact_not_found'
    )
    fixture.tablesReady = false
    expect(await service().read(actor, {}, NOW)).toMatchObject({
      can_compose: false,
      compose_reason_code: 'outbound_unavailable',
    })
  })

  it('names a reconnect instead of a missing account when the only sender needs reauth', async () => {
    fixture.senders = [{ ...readySender, status: 'revoked' }]
    expect(await service().read(actor, {}, NOW)).toMatchObject({
      can_compose: true,
      can_send: false,
      send_reason_code: 'sender_reauth_required',
    })
    fixture.senders = []
    expect((await service().read(actor, {}, NOW)).send_reason_code).toBe('no_sender_account')
  })

  it('blocks sending while an attachment of the draft is still processing', async () => {
    fixture.draft = [
      {
        id: 'draft',
        version: 2,
        state: 'draft',
        attachments: [
          { asset_id: 'a1', version: 1 },
          { asset_id: 'a2', version: 1 },
        ],
      },
    ]
    fixture.assets = [
      { asset_status: 'ready', version_status: 'ready' },
      { asset_status: 'processing', version_status: 'processing' },
    ]
    const read = await service().read(actor, { draftId: 'draft' }, NOW)
    expect(read.can_send).toBe(false)
    expect(read.send_reason_code).toBe('attachment_not_ready')
    expect(read.draft?.attachments.map((item) => item.state)).toEqual(['ready', 'processing'])
  })

  it('treats an internal-only backing referenced by an existing draft as unavailable', async () => {
    fixture.draft = [
      {
        id: 'draft',
        version: 2,
        state: 'draft',
        attachments: [{ asset_id: 'internal', version: 1 }],
      },
    ]
    fixture.assets = []

    const read = await service().read(actor, { draftId: 'draft' }, NOW)

    expect(read).toMatchObject({ can_send: false, send_reason_code: 'attachment_unavailable' })
    const attachmentRead = fixture.calls.find((call) =>
      call.query.startsWith('SELECT a.status::text')
    )
    expect(carriesInternalBackingFence(attachmentRead)).toBe(true)
  })

  it('measures automatic delivery from a fresh heartbeat record only', async () => {
    const fresh = new Date(NOW - 60_000)
    expect(
      (
        await service({
          finished_at: fresh,
          lanes: [{ lane: 'outbound.send_drain', status: 'ran' }],
        }).read(actor, {}, NOW)
      ).delivery
    ).toEqual({ automatic: 'active', reason_code: null, observed_at: fresh.toISOString() })
    expect(
      (
        await service({
          finished_at: fresh,
          lanes: [{ lane: 'outbound.send_drain', status: 'skipped' }],
        }).read(actor, {}, NOW)
      ).delivery.reason_code
    ).toBe('drain_not_enabled')
    expect(
      (
        await service({
          finished_at: new Date(NOW - OUTBOUND_DRAIN_FRESHNESS_MS - 1),
          lanes: [{ lane: 'outbound.send_drain', status: 'ran' }],
        }).read(actor, {}, NOW)
      ).delivery
    ).toMatchObject({ automatic: 'inactive', reason_code: 'no_recent_heartbeat' })
    expect((await service(null).read(actor, {}, NOW)).delivery).toEqual({
      automatic: 'inactive',
      reason_code: 'no_recent_heartbeat',
      observed_at: null,
    })
  })

  it('pages the caller’s own files with an exact total and escaped search', async () => {
    fixture.candidates = [
      {
        asset_id: 'a1',
        version: 1,
        filename: 'offer.pdf',
        title: 'TEST readable offer',
        created_at: new Date(NOW),
        mime: 'application/pdf',
        size_bytes: '1024',
        asset_status: 'ready',
        version_status: 'ready',
        updated_at: new Date(NOW),
      },
      {
        asset_id: 'a2',
        version: 1,
        filename: 'next.pdf',
        title: null,
        created_at: new Date(NOW),
        mime: 'application/pdf',
        size_bytes: null,
        asset_status: 'uploading',
        version_status: 'uploading',
        updated_at: new Date(NOW),
      },
    ]
    fixture.total = '7'
    const page = await service().attachmentCandidates(actor, { search: '50%_off', limit: 1 })
    expect(page).toEqual({
      items: [
        {
          asset_id: 'a1',
          version: 1,
          filename: 'offer.pdf',
          display_title: 'TEST readable offer',
          created_at: new Date(NOW).toISOString(),
          mime: 'application/pdf',
          size_bytes: 1024,
          state: 'ready',
          updated_at: new Date(NOW).toISOString(),
        },
      ],
      total: 7,
      next_cursor: '1',
    })
    const where = fixture.calls.find((call) => call.query.startsWith('SELECT count(*)'))
    expect(JSON.stringify(where)).toContain('50\\\\%\\\\_off')
    expect(JSON.stringify(where)).toContain('tenant')
    expect(JSON.stringify(where)).toContain('user')
    const candidateRead = fixture.calls.find((call) =>
      call.query.startsWith('SELECT a.id AS asset_id')
    )
    expect(carriesInternalBackingFence(candidateRead)).toBe(true)
    expect(carriesInternalBackingFence(where)).toBe(true)
  })
  it('never presents an internal handle or bare UUID as the display title', () => {
    expect(attachmentDisplayTitle('art_internal_123', 'TEST quote.pdf')).toBe('TEST quote.pdf')
    expect(attachmentDisplayTitle('00000000-0000-4000-8000-000000000001', 'art_internal_123.pdf')).toBe('Untitled file')
    expect(attachmentDisplayTitle('TEST Human title', 'other.pdf')).toBe('TEST Human title')
  })

  it('keeps q/type/contact restrictions in both page and exact-total queries', async () => {
    await service().attachmentCandidates(actor, { q: 'TEST quote', type: 'pdf', scope: 'contact:00000000-0000-4000-8000-000000000001' })
    const page = fixture.calls.find(call => call.query.startsWith('SELECT a.id AS asset_id'))
    const count = fixture.calls.find(call => call.query.startsWith('SELECT count(*)'))
    for (const query of [page, count]) {
      const text = JSON.stringify(query)
      expect(text).toContain('application/pdf')
      expect(text).toContain('asset_entity_links')
      expect(text).toContain('contact_company')
      expect(text).toContain('email_attachment')
      expect(text).toContain('thread_participant')
      expect(text).toContain('00000000-0000-4000-8000-000000000001')
      expect(carriesInternalBackingFence(query)).toBe(true)
    }
  })

  it('derives recent usage from scoped draft/send attachments instead of asset update time', async () => {
    await service().attachmentCandidates(actor, { scope: 'recent', type: 'all' })
    const page = fixture.calls.find(call => call.query.startsWith('SELECT a.id AS asset_id'))
    const count = fixture.calls.find(call => call.query.startsWith('SELECT count(*)'))
    for (const query of [page, count]) {
      const text = JSON.stringify(query)
      expect(text).toContain('public.outbound_draft')
      expect(text).toContain('public.outbound_send')
      expect(text).toContain('max(usage.used_at)')
      expect(text).toContain('used.last_used_at IS NOT NULL')
      expect(text).toContain('tenant')
      expect(text).toContain('user')
    }
  })

})
