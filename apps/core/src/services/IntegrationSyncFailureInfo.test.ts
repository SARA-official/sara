import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { notifyIntegrationSyncFailureInfo } from './IntegrationSyncFailureInfo'

const tenant = '11111111-1111-4111-8111-111111111111'
const accountId = '22222222-2222-4222-8222-222222222222'
const user = '33333333-3333-4333-8333-333333333333'
const episode = '44444444-4444-4444-8444-444444444444'
const at = new Date('2026-11-05T12:00:00Z')
const outage = { mail_sync_failed: true, sync_failure_started_at: '2026-11-05T09:00:00Z', sync_failure_episode_id: episode }
const source = { tenantId: tenant, accountId }

function fixture(provider: 'google' | 'imap' = 'google') {
  const queries: CompiledQuery[] = [], notifications: Record<string, any>[] = []
  const account = { id: accountId, tenant_id: tenant, user_id: user, provider, account_label: 'TEST mailbox',
    account_email: 'test@example.invalid', status: 'active', heartbeat_sync_enabled: true,
    enabled_products: { mail: true }, capabilities: {}, deleted_at: null,
    last_heartbeat_error: { ...outage } as Record<string, unknown> | null,
    last_delta_sync_at: at, last_full_sync_at: null, next_retry_at: new Date('2026-11-05T13:00:00Z') }
  let member = true
  let language = 'de'
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('from "integration_account"'))
      return { rows: q.parameters.includes(tenant) && q.parameters.includes(accountId) ? [account] : [] }
    if (q.sql.includes('FROM user_profiles')) return { rows: member ? [{ id: user, language }] : [] }
    if (q.sql.startsWith('insert into "user_notification"')) {
      const columns = q.sql.match(/\(([^)]+)\) values/)![1].split(',').map(x => x.trim().replaceAll('"', ''))
      notifications.push(Object.fromEntries(columns.map((name, i) => [name, q.parameters[i]])))
      return { rows: [], numAffectedRows: 1n }
    }
    if (q.sql.startsWith('update "user_notification"') && q.sql.includes('"dedupe_key"')) {
      const row = notifications.find(n => q.parameters.includes(n.dedupe_key))
      if (!row) return { rows: [], numUpdatedRows: 0n }
      const [profile, severity, title, body, href, metadata] = q.parameters
      Object.assign(row, { user_profile_id: profile, severity, title, body, href, metadata: JSON.parse(String(metadata)) })
      return { rows: [], numUpdatedRows: 1n }
    }
    if (q.sql.startsWith('update "user_notification"') && q.sql.includes('mailbox_ended')) {
      const rows = notifications.filter(n => q.parameters.includes(n.id))
      for (const row of rows) {
        row.resolved_at ??= at
        row.metadata.mailbox_ended = true
      }
      return { rows }
    }
    if (q.sql.includes('from "user_notification"') && q.sql.includes('"dedupe_key" ='))
      return { rows: notifications.filter(n => q.parameters.includes(n.dedupe_key)) }
    if (q.sql.includes('from "user_notification"')) {
      const origin = q.parameters.at(-1)
      return { rows: notifications.filter(n => !n.metadata.mailbox_ended && (n.metadata.origin ?? null) === origin) }
    }
    return { rows: [], numAffectedRows: 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: d => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, notifications, account, setLanguage: (value: string) => { language = value }, revoke: () => { member = false } }
}

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(at.getTime()) })
afterEach(() => { vi.restoreAllMocks() })

it('stores one warning and task for the scoped owner and preserves the receipt on repeat', async () => {
  const f = fixture()
  try {
    await notifyIntegrationSyncFailureInfo(f.db, { ...source, episodeId: episode })
    expect(f.notifications).toHaveLength(1)
    const row = f.notifications[0]
    expect(row).toMatchObject({ type: 'sara.info', severity: 'warning', entity_type: 'integration_sync_episode', entity_id: episode,
      tenant_id: tenant, user_id: user, href: `/settings/integrations?account=${accountId}`,
      metadata: { item_kinds: ['warning', 'task'], provenance: { actor: 'integration_sync', account_id: accountId } } })
    row.read_at = at
    row.dismissed_at = at
    const original = structuredClone(row)
    await notifyIntegrationSyncFailureInfo(f.db, source)
    expect(f.notifications).toEqual([original])
    expect(f.queries.some(q => q.sql.includes('for update') && q.parameters.includes(tenant) && q.parameters.includes(accountId))).toBe(true)
    f.account.last_heartbeat_error = null
    await notifyIntegrationSyncFailureInfo(f.db, source)
    expect(row.resolved_at).toBeInstanceOf(Date)
  } finally { await f.db.destroy() }
})

it('keeps one IMAP warning across send-only, both affected paths, and read recovery', async () => {
  const f = fixture('imap')
  try {
    f.account.last_heartbeat_error = null
    await notifyIntegrationSyncFailureInfo(f.db, source)
    const row = f.notifications[0]
    const receiptId = row.id
    expect(row.metadata.connection_problem).toBe('send')
    expect(row.body).toContain('Der Mailimport funktioniert weiterhin.')
    f.account.last_heartbeat_error = { ...outage }
    await notifyIntegrationSyncFailureInfo(f.db, source)
    expect(row.metadata.mail_sync_failed).toBe(true)
    expect(row.body).toContain('wiederholt fehlgeschlagen')
    expect(row.body).not.toContain('funktioniert weiterhin')
    f.account.last_heartbeat_error = null
    await notifyIntegrationSyncFailureInfo(f.db, source)
    expect(f.notifications.map(n => n.id)).toEqual([receiptId])
    expect(row.metadata.mail_sync_failed).toBeUndefined()
    expect(row.resolved_at).toBeNull()
    f.account.heartbeat_sync_enabled = false
    await notifyIntegrationSyncFailureInfo(f.db, source)
    expect(row.resolved_at).toBeInstanceOf(Date)
  } finally { await f.db.destroy() }
})

it.each(['recent', 'calendar_only', 'paused', 'foreign_tenant', 'revoked_member', 'lane_test', 'stale_episode', 'wrong_exclusion'])('does not deliver for %s', async kind => {
  const f = fixture()
  try {
    if (kind === 'recent') f.account.last_heartbeat_error!.sync_failure_started_at = '2026-11-05T11:00:00Z'
    if (kind === 'calendar_only') f.account.last_heartbeat_error!.mail_sync_failed = false
    if (kind === 'paused') f.account.status = 'paused'
    if (kind === 'revoked_member') f.revoke()
    if (kind === 'lane_test') f.account.last_heartbeat_error!.origin = 'lane_test'
    await notifyIntegrationSyncFailureInfo(f.db, {
      ...source, tenantId: kind === 'foreign_tenant' ? 'foreign' : tenant,
      ...(kind === 'stale_episode' ? { episodeId: user } : {}),
      ...(kind === 'wrong_exclusion' ? { episodeId: episode, reason: 'TENANT_NOT_ADMITTED' } : {}),
    })
    expect(f.notifications).toHaveLength(0)
  } finally { await f.db.destroy() }
})

it.each(['de', 'en'])('keeps the existing localized tenant exclusion and acceptance provenance (%s)', async language => {
  const f = fixture()
  try {
    f.setLanguage(language)
    f.account.last_heartbeat_error = { code: 'TENANT_NOT_ADMITTED', occurred_at: at.toISOString(), sync_failure_episode_id: episode }
    await notifyIntegrationSyncFailureInfo(f.db, { ...source, episodeId: episode, reason: 'TENANT_NOT_ADMITTED', origin: 'acceptance' })
    expect(f.notifications).toHaveLength(1)
    const row = f.notifications[0]
    expect(row.title).toBe(language === 'de'
      ? 'Automatischer Abgleich für diesen Arbeitsbereich nicht freigeschaltet'
      : 'Automatic synchronization is not enabled for this workspace')
    expect(row.metadata.origin).toBe('acceptance')
    expect(row.toast_shown_at).toBeInstanceOf(Date)
  } finally { await f.db.destroy() }
})
