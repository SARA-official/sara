import { expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

// Lifecycle writing delegates cancellation authority to the existing status owner.
vi.mock('./outbound/delivery/OutboundDeliveryCommands', () => ({ OutboundDeliveryCommands: class {
  constructor(private readonly db: Kysely<any>) {}
  async status() {
    const current = (await sql<any>`SELECT * FROM public.outbound_send AS send`.execute(this.db)).rows[0]
    return { commands: { cancel: { available: current?.send_status === 'queued' ||
      current?.send_status === 'failed' && current.retry_eligible === true } } }
  }
} }))

const input = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  sendId: '00000000-0000-4000-8000-000000000003',
}
function fixture() {
  const queries: CompiledQuery[] = [], notifications: Record<string, any>[] = []
  const state = {
    owned: true, member: true,
    send: { id: input.sendId, send_status: 'queued', subject: 'TEST 8.39 retained subject',
      draft_id: '00000000-0000-4000-8000-000000000004', contact_id: null, draft_state: 'queued',
      next_retry_at: '2026-11-11T23:59:00.000Z' as string | null, retry_eligible: false,
      run_origin: null as string | null },
  }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('FROM public.outbound_send AS send')) return { rows: state.owned ? [{ ...state.send }] : [] }
    if (query.sql.includes('FROM public.user_profiles AS profile')) return { rows: state.member
      ? [{ id: 'profile-with-another-home-workspace', language: 'en' }] : [] }
    if (query.sql.startsWith('update "user_notification"')) {
      const key = query.parameters.find(value => typeof value === 'string' && value.startsWith('outbound.send:'))
      const row = notifications.find(value => value.dedupe_key === key)
      if (!row) return { rows: [], numAffectedRows: 0n }
      const assignments = query.sql.slice(query.sql.indexOf(' set ') + 5, query.sql.indexOf(' where '))
      for (const match of assignments.matchAll(/"([a-z_]+)" = \$(\d+)/g)) row[match[1]!] = query.parameters[Number(match[2]) - 1]
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.startsWith('insert into "user_notification"')) {
      const columns = query.sql.match(/\(([^)]+)\) values/)![1]!.split(',').map(value => value.trim().replaceAll('"', ''))
      notifications.push(Object.fromEntries(columns.map((column, index) => [column, query.parameters[index]])))
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.includes('from "user_notification"')) return { rows: notifications }
    if (query.sql.startsWith('update "lagebild_section"')) return { rows: [{ user_id: input.userId }], numAffectedRows: 1n }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, state, queries, notifications, service: new NotificationService(db as never) }
}

it('updates one owned queued-to-sent notice, with existing cancel route and preserved interactions', async () => {
  const f = fixture()
  try {
    await f.service.syncOutboundSend(input)
    expect(f.notifications).toHaveLength(1)
    const row = f.notifications[0]!, id = row.id
    expect(row).toMatchObject({ type: 'outbound.send', dedupe_key: `outbound.send:${input.sendId}`,
      tenant_id: input.tenantId, user_id: input.userId, resolved_at: null,
      user_profile_id: 'profile-with-another-home-workspace' })
    expect(row.metadata).toMatchObject({ presentation: 'outbound_send', state: 'queued', draft_id: f.state.send.draft_id,
      subject: f.state.send.subject, status_url: `/api/outbound/send/${input.sendId}`,
      hold_until: '2026-11-11T23:59:00.000Z',
      cancel: { method: 'POST', url: `/api/outbound/send/${input.sendId}/cancel`, available: true } })
    // A TEST-looking subject is not execution provenance.
    expect(row.metadata.origin).toBeUndefined()
    const readAt = new Date('2026-11-11T22:00:00.000Z'), toastAt = new Date('2026-11-11T22:00:01.000Z')
    row.read_at = readAt; row.toast_shown_at = toastAt
    f.state.send.send_status = 'sent'; f.state.send.next_retry_at = null
    await f.service.syncOutboundSend(input)
    expect(f.notifications).toHaveLength(1)
    expect(row.id).toBe(id)
    expect(row).toMatchObject({ severity: 'success', read_at: readAt, toast_shown_at: toastAt,
      dismissed_at: null, resolved_at: null })
    expect(row.body).toContain('mail provider accepted')
    expect(row.body).toContain('Delivery and reading are not confirmed')
    expect(row.metadata).toMatchObject({ state: 'sent', hold_until: null, cancel: { available: false } })
    const dismissedAt = new Date(); row.dismissed_at = dismissedAt
    await f.service.syncOutboundSend(input)
    expect(row.dismissed_at).toBe(dismissedAt)
    expect(row.toast_shown_at).toBe(toastAt)
    const source = f.queries.find(query => query.sql.includes('FROM public.outbound_send AS send'))!
    expect(source.parameters).toEqual([input.sendId, input.tenantId, input.userId])
    expect(source.sql).toContain('draft.tenant_id = send.tenant_id AND draft.user_id = send.user_id')
    const profile = f.queries.find(query => query.sql.includes('FROM public.user_profiles AS profile'))!
    expect(profile.sql).toContain('public.user_roles')
    expect(profile.sql).not.toContain('profile.tenant_id')
    expect(f.queries.filter(query => query.sql.startsWith('update "lagebild_section"'))).toHaveLength(3)
  } finally { await f.db.destroy() }
})

it('uses persisted send-receipt lane-test origin on worker updates even when the initial notice was suppressed', async () => {
  const f = fixture()
  try {
    f.state.send.run_origin = 'lane_test'
    await f.service.syncOutboundSend(input)
    f.state.send.send_status = 'sent'
    await f.service.syncOutboundSend({ ...input, origin: 'acceptance' })
    expect(f.notifications).toHaveLength(0)
    const source = f.queries.find(query => query.sql.includes('FROM public.outbound_send AS send'))!
    expect(source.sql).toContain("receipt.operation = 'send'")
    expect(source.sql).toContain("'{run_test_provenance,run_origin}'")
  } finally { await f.db.destroy() }
})

it('keeps acceptance notices quiet and leaves pause/quiet-hour delivery with the existing owner', async () => {
  const f = fixture()
  try {
    f.state.send.run_origin = 'acceptance'
    await f.service.syncOutboundSend(input)
    expect(f.notifications[0]?.metadata.origin).toBe('acceptance')
    expect(f.notifications[0]?.toast_shown_at).toBeInstanceOf(Date)
    vi.spyOn(f.service, 'resolveFinishedConditions').mockResolvedValue(undefined)
    const pause = vi.spyOn(f.service, 'getDeliveryPause').mockResolvedValue({ pause_until: null, active: true })
    const quiet = vi.spyOn(f.service, 'getQuietHours').mockResolvedValue({ quiet_hours: null, active: false, invalid: false })
    expect(await f.service.listForUser({ ...input, state: 'toast_pending' })).toEqual({ notifications: [], next_cursor: null })
    pause.mockResolvedValue({ pause_until: null, active: false })
    quiet.mockResolvedValue({ quiet_hours: null, active: true, invalid: false })
    expect(await f.service.listForUser({ ...input, state: 'toast_pending' })).toEqual({ notifications: [], next_cursor: null })
  } finally { vi.restoreAllMocks(); await f.db.destroy() }
})

it('does not write a notice for an unowned send or recipient without current membership', async () => {
  const f = fixture()
  try {
    f.state.owned = false
    await expect(f.service.syncOutboundSend(input)).rejects.toThrow('OUTBOUND_NOTIFICATION_SEND_UNAVAILABLE')
    f.state.owned = true; f.state.member = false
    await expect(f.service.syncOutboundSend(input)).rejects.toThrow('OUTBOUND_NOTIFICATION_RECIPIENT_UNAVAILABLE')
    expect(f.notifications).toHaveLength(0)
  } finally { await f.db.destroy() }
})
