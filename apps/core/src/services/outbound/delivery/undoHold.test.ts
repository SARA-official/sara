import { expect, it, vi } from 'vitest'
vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../OutboundSendService', () => ({ OUTBOUND_MAX_TOTAL_ATTEMPTS: 10, outboundSendService: {}, OutboundSendCommandError: class extends Error {} }))
import { OUTBOUND_SEND_UNDO_DELAY_MS } from './retryPolicy'
import { presentOutboundSend, type OutboundSendRow } from './OutboundDeliveryCommands'
const now = Date.parse('2026-11-11T23:00:10Z')
const schema = { ready: true, missing: [], cancelledStatus: true, cancelledAt: true, reconciliationEvidence: true, draftVersionOnce: true }
const row = { id: 'TEST send', send_status: 'queued', retry_count: 0, retry_eligible: false,
  created_at: '2026-11-11T23:00:00Z', updated_at: '2026-11-11T23:00:00Z', next_retry_at: '2026-11-11T23:00:30Z',
  to_addrs: [], cc_addrs: [], bcc_addrs: [], attachments: [], from_addr: {}, late_seen: false } as unknown as OutboundSendRow
it('exposes the actual queued deadline and server remaining time within the allowed window', () => {
  expect(OUTBOUND_SEND_UNDO_DELAY_MS).toBeGreaterThanOrEqual(10_000)
  expect(OUTBOUND_SEND_UNDO_DELAY_MS).toBeLessThanOrEqual(30_000)
  const status = presentOutboundSend(row, schema, now)
  expect(status.undo).toEqual({ hold_until: '2026-11-11T23:00:30.000Z', remaining_ms: 20_000 })
  expect(status.commands.cancel.available).toBe(true)
})
it('does not call a failed retry backoff an undo hold or offer recall after claim', () => {
  expect(presentOutboundSend({ ...row, send_status: 'failed' }, schema, now).undo?.remaining_ms).toBe(0)
  const sending = presentOutboundSend({ ...row, send_status: 'sending' }, schema, now)
  expect(sending.undo?.hold_until).toBeNull()
  expect(sending.commands.cancel.available).toBe(false)
})
